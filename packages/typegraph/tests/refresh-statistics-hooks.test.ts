/**
 * Automatic planner-statistics refresh after bulk maintenance verbs.
 *
 * Fresh bulk loads and freshly created indexes run against stale planner
 * statistics until ANALYZE runs (documented regressions: 0.5ms → 5ms
 * traversals on Postgres, 0.9ms → 23ms fulltext on SQLite), so
 * `importGraph` and `materializeIndexes` refresh statistics by default.
 *
 * A new SQLite database starts with declared statistics, all describing
 * relations of one nominal size, so a row of any other size is one ANALYZE
 * measured. An index created later has a row only once a refresh gave it one.
 */
import { sql } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { defineGraph, defineNode } from "../src";
import { deriveBackend } from "../src/backend/derive-backend";
import {
  createLocalSqliteBackend,
  type LocalSqliteBackendResult,
} from "../src/backend/sqlite/local";
import type { GraphBackend } from "../src/backend/types";
import { defineNodeIndex } from "../src/indexes";
import {
  exportGraph,
  importGraph,
  ImportOptionsSchema,
} from "../src/interchange";
import { createStore, createStoreWithSchema } from "../src/store/store";

const Person = defineNode("Person", {
  schema: z.object({ name: z.string(), email: z.string() }),
});

function buildGraph() {
  return defineGraph({
    id: "stats-refresh",
    nodes: { Person: { type: Person } },
    edges: {},
  });
}

function buildIndexedGraph() {
  const personEmail = defineNodeIndex(Person, { fields: ["email"] });
  return defineGraph({
    id: "stats-refresh-indexed",
    nodes: { Person: { type: Person } },
    edges: {},
    indexes: [personEmail],
  });
}

function hasMeasuredStatistics(result: LocalSqliteBackendResult): boolean {
  const rows = result.db.all(
    sql`SELECT idx FROM sqlite_stat1 WHERE stat NOT LIKE '1000000 %'`,
  );
  return rows.length > 0;
}

function hasDeclaredIndexStatistics(result: LocalSqliteBackendResult): boolean {
  const rows = result.db.all(
    sql`SELECT idx FROM sqlite_stat1 WHERE tbl = 'typegraph_nodes' AND idx NOT LIKE '%typegraph_nodes%'`,
  );
  return rows.length > 0;
}

async function buildExportedData() {
  const source = createLocalSqliteBackend();
  try {
    const sourceStore = createStore(buildGraph(), source.backend);
    await sourceStore.nodes.Person.create({
      name: "Ada",
      email: "ada@example.com",
    });
    await sourceStore.nodes.Person.create({
      name: "Grace",
      email: "grace@example.com",
    });
    return await exportGraph(sourceStore);
  } finally {
    await source.backend.close();
  }
}

describe("importGraph statistics refresh", () => {
  it("refreshes statistics by default after a mutating import", async () => {
    const target = createLocalSqliteBackend();
    try {
      const store = createStore(buildGraph(), target.backend);
      const data = await buildExportedData();

      const result = await importGraph(
        store,
        data,
        ImportOptionsSchema.parse({ onConflict: "skip" }),
      );

      expect(result.nodes.created).toBe(2);
      expect(hasMeasuredStatistics(target)).toBe(true);
    } finally {
      await target.backend.close();
    }
  });

  it("skips the refresh with refreshStatistics: false", async () => {
    const target = createLocalSqliteBackend();
    try {
      const store = createStore(buildGraph(), target.backend);
      const data = await buildExportedData();

      const result = await importGraph(store, data, {
        ...ImportOptionsSchema.parse({ onConflict: "skip" }),
        refreshStatistics: false,
      });

      expect(result.nodes.created).toBe(2);
      expect(hasMeasuredStatistics(target)).toBe(false);
    } finally {
      await target.backend.close();
    }
  });

  it("does not fail a committed import when the refresh itself fails", async () => {
    const target = createLocalSqliteBackend();
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {
      // Swallow the expected warning — asserted via the spy below.
    });
    try {
      const failing: GraphBackend = deriveBackend(target.backend, {
        refreshStatistics: () => Promise.reject(new Error("stats refused")),
      });
      const store = createStore(buildGraph(), failing);
      const data = await buildExportedData();

      const result = await importGraph(
        store,
        data,
        ImportOptionsSchema.parse({ onConflict: "skip" }),
      );

      // The rows committed before the refresh ran; a failed maintenance
      // step degrades to a warning instead of a thrown failure that could
      // push callers into retrying a completed import.
      expect(result.nodes.created).toBe(2);
      expect(result.success).toBe(true);
      expect(warnSpy).toHaveBeenCalledOnce();
    } finally {
      warnSpy.mockRestore();
      await target.backend.close();
    }
  });

  it("skips the refresh when the import mutated nothing", async () => {
    const empty = createLocalSqliteBackend();
    const target = createLocalSqliteBackend();
    try {
      const emptyExport = await exportGraph(
        createStore(buildGraph(), empty.backend),
      );
      const store = createStore(buildGraph(), target.backend);

      const result = await importGraph(
        store,
        emptyExport,
        ImportOptionsSchema.parse({ onConflict: "skip" }),
      );

      expect(result.nodes.created).toBe(0);
      expect(hasMeasuredStatistics(target)).toBe(false);
    } finally {
      await empty.backend.close();
      await target.backend.close();
    }
  });
});

describe("materializeIndexes statistics refresh", () => {
  it("refreshes statistics by default after creating indexes", async () => {
    const target = createLocalSqliteBackend();
    try {
      const [store] = await createStoreWithSchema(
        buildIndexedGraph(),
        target.backend,
      );

      const result = await store.materializeIndexes();

      expect(result.results.some((entry) => entry.status === "created")).toBe(
        true,
      );
      expect(hasDeclaredIndexStatistics(target)).toBe(true);
    } finally {
      await target.backend.close();
    }
  });

  it("skips the refresh with refreshStatistics: false", async () => {
    const target = createLocalSqliteBackend();
    try {
      const [store] = await createStoreWithSchema(
        buildIndexedGraph(),
        target.backend,
      );

      await store.materializeIndexes({ refreshStatistics: false });

      expect(hasDeclaredIndexStatistics(target)).toBe(false);
    } finally {
      await target.backend.close();
    }
  });

  it("skips the refresh when nothing new was created", async () => {
    const target = createLocalSqliteBackend();
    try {
      const [store] = await createStoreWithSchema(
        buildIndexedGraph(),
        target.backend,
      );

      await store.materializeIndexes({ refreshStatistics: false });
      // Second call finds everything alreadyMaterialized — no fresh DDL, so
      // the default refresh must not fire either.
      const second = await store.materializeIndexes();

      expect(
        second.results.every((entry) => entry.status === "alreadyMaterialized"),
      ).toBe(true);
      expect(hasDeclaredIndexStatistics(target)).toBe(false);
    } finally {
      await target.backend.close();
    }
  });
});
