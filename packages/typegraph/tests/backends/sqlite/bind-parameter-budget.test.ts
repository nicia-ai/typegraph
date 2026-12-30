/**
 * Per-driver bound-parameter budget detection.
 *
 * SQLite's classic compiled-in ceiling was 999 bound parameters; SQLite
 * 3.32.0 raised the default `SQLITE_MAX_VARIABLE_NUMBER` to 32,766 and
 * better-sqlite3 compiles it in explicitly. Cloudflare D1 caps statements at
 * ~100 bound parameters. The backend must detect the real budget per driver
 * (batch chunk math derives from it) instead of assuming the historic 999:
 * too low wastes ~33× round trips on bulk inserts; too high breaks D1.
 */
import { createClient } from "@libsql/client";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { describe, expect, it } from "vitest";
import { z } from "zod";

import { createStore, defineGraph, defineNode } from "../../../src";
import { wrapWithManagedClose } from "../../../src/backend/derive-backend";
import {
  computeSqliteBatchChunkSizes,
  createSqliteBackend,
} from "../../../src/backend/drizzle/sqlite";
import { createLibsqlBackend } from "../../../src/backend/sqlite/libsql";
import { createLocalSqliteBackend } from "../../../src/backend/sqlite/local";
import {
  DURABLE_OBJECT_MAX_BIND_PARAMETERS,
  SQLITE_MAX_BIND_PARAMETERS,
} from "../../../src/backend/types";
import { requireDefined } from "../../../src/utils/presence";
import { createTestBackend, createTestDatabase } from "../../test-utils";

const MODERN_BETTER_SQLITE3_BUDGET = 32_766;

const Person = defineNode("Person", {
  schema: z.object({ name: z.string(), index: z.number() }),
});

const graph = defineGraph({
  id: "bind-budget",
  nodes: { Person: { type: Person } },
  edges: {},
});

describe("SQLite bind-parameter budget detection", () => {
  it("detects better-sqlite3's compiled-in 32,766 budget", () => {
    const backend = createTestBackend();
    expect(backend.capabilities.maxBindParameters).toBe(
      MODERN_BETTER_SQLITE3_BUDGET,
    );
  });

  it("keeps the conservative 999 floor for async drivers (libsql)", async () => {
    const client = createClient({ url: ":memory:" });
    const { backend } = await createLibsqlBackend(client);
    const managed = wrapWithManagedClose(backend, () => {
      client.close();
    });
    try {
      expect(managed.capabilities.maxBindParameters).toBe(
        SQLITE_MAX_BIND_PARAMETERS,
      );
    } finally {
      await managed.close();
    }
  });

  it("honors an explicit capabilities override", async () => {
    const { backend } = createLocalSqliteBackend({
      capabilities: { maxBindParameters: 45 },
    });
    try {
      expect(backend.capabilities.maxBindParameters).toBe(45);

      // Batch chunk math derives from the override: 45 params → 5-row node
      // insert chunks, so 30 creates must span multiple chunks and still
      // round-trip intact.
      const store = createStore(graph, backend);
      const created = await store.nodes.Person.bulkCreate(
        Array.from({ length: 30 }, (_, index) => ({
          props: { name: `person-${index}`, index },
        })),
      );
      expect(created).toHaveLength(30);
    } finally {
      await backend.close();
    }
  });

  it("splits kinds and keys of a joined claim read within the budget", async () => {
    const budget = 12;
    const sqlite = new Database(":memory:");
    const bound: number[] = [];
    const prepare = sqlite.prepare.bind(sqlite);
    sqlite.prepare = ((text: string) => {
      if (text.includes('"claim_key"')) bound.push(text.split("?").length - 1);
      return prepare(text);
    });
    const backend = createSqliteBackend(drizzle(sqlite), {
      capabilities: { maxBindParameters: budget },
    });
    try {
      await backend.bootstrapTables?.();
      const nodeKinds = Array.from({ length: 7 }, (_, index) => `Kind${index}`);
      const keys = Array.from({ length: 23 }, (_, index) => `key-${index}`);
      const expected = [];
      for (const nodeKind of nodeKinds)
        for (const key of keys) {
          const nodeId = `${nodeKind}/${key}`;
          expected.push(nodeId);
          await backend.insertUnique({
            graphId: graph.id,
            nodeKind,
            constraintName: "email",
            key,
            nodeId,
            concreteKind: nodeKind,
          });
        }

      const holders = await requireDefined(backend.findUniqueHolders)({
        graphId: graph.id,
        nodeKinds,
        constraintName: "email",
        keys,
      });

      expect(holders.map(({ claim }) => claim.node_id).toSorted()).toEqual(
        expected.toSorted(),
      );
      expect(bound.length).toBeGreaterThan(1);
      expect(Math.max(...bound)).toBeLessThanOrEqual(budget);
    } finally {
      await backend.close();
      sqlite.close();
    }
  });

  it("caps an explicit do-sqlite profile in the default unit-test lane", () => {
    const backend = createSqliteBackend(createTestDatabase(), {
      capabilities: { maxBindParameters: 999 },
      executionProfile: { transactionMode: "do-sqlite" },
    });

    expect(backend.capabilities.maxBindParameters).toBe(
      DURABLE_OBJECT_MAX_BIND_PARAMETERS,
    );
  });

  it("bulk-creates beyond the historic 999-parameter budget in one call", async () => {
    // 1,000 rows × 9 insert params = 9,000 bound parameters — impossible in
    // a single chunk under the old 999 ceiling, comfortably one chunk under
    // the detected better-sqlite3 budget.
    const backend = createTestBackend();
    const store = createStore(graph, backend);

    const created = await store.nodes.Person.bulkCreate(
      Array.from({ length: 1000 }, (_, index) => ({
        props: { name: `person-${index}`, index },
      })),
    );

    expect(created).toHaveLength(1000);
    const last = await store.nodes.Person.getById(
      requireDefined(created[999]).id,
    );
    expect(last?.index).toBe(999);
  });
});

describe("computeSqliteBatchChunkSizes", () => {
  it("reproduces the historic chunk sizes at the 999 floor", () => {
    expect(computeSqliteBatchChunkSizes(999)).toEqual({
      checkUniqueBatchChunkSize: 996,
      embeddingUpsertBatchSize: 199,
      edgeInsertBatchSize: 71,
      edgeSchemaFencedInsertBatchSize: 71,
      fulltextUpsertBatchSize: 166,
      findEdgesEndpointChunkSize: 993,
      fulltextDeleteChunkSize: 997,
      getEdgesChunkSize: 998,
      getNodesChunkSize: 997,
      nodeInsertBatchSize: 111,
      nodeSchemaFencedInsertBatchSize: 110,
      uniqueDeleteChunkSize: 997,
      uniqueInsertBatchSize: 166,
    });
  });

  it("scales chunk sizes with the modern budget", () => {
    expect(computeSqliteBatchChunkSizes(MODERN_BETTER_SQLITE3_BUDGET)).toEqual({
      checkUniqueBatchChunkSize: 32_763,
      embeddingUpsertBatchSize: 6553,
      edgeInsertBatchSize: 2340,
      edgeSchemaFencedInsertBatchSize: 2340,
      fulltextUpsertBatchSize: 5461,
      findEdgesEndpointChunkSize: 32_760,
      fulltextDeleteChunkSize: 32_764,
      getEdgesChunkSize: 32_765,
      getNodesChunkSize: 32_764,
      nodeInsertBatchSize: 3640,
      nodeSchemaFencedInsertBatchSize: 3640,
      uniqueDeleteChunkSize: 32_764,
      uniqueInsertBatchSize: 5461,
    });
  });

  it("keeps fulltext batches within D1's ~100-bind cap", () => {
    const sizes = computeSqliteBatchChunkSizes(100);
    // 6 binds per fulltext row: 16 rows/statement fits, 17 would not.
    expect(sizes.fulltextUpsertBatchSize).toBe(16);
    expect(sizes.fulltextDeleteChunkSize).toBe(98);
    expect(sizes.nodeSchemaFencedInsertBatchSize).toBe(10);
    expect(
      computeSqliteBatchChunkSizes(101).nodeSchemaFencedInsertBatchSize,
    ).toBe(11);
  });

  it("never returns a chunk size below one", () => {
    expect(computeSqliteBatchChunkSizes(1)).toEqual({
      checkUniqueBatchChunkSize: 1,
      embeddingUpsertBatchSize: 1,
      edgeInsertBatchSize: 1,
      edgeSchemaFencedInsertBatchSize: 1,
      fulltextUpsertBatchSize: 1,
      findEdgesEndpointChunkSize: 1,
      fulltextDeleteChunkSize: 1,
      getEdgesChunkSize: 1,
      getNodesChunkSize: 1,
      nodeInsertBatchSize: 1,
      nodeSchemaFencedInsertBatchSize: 1,
      uniqueDeleteChunkSize: 1,
      uniqueInsertBatchSize: 1,
    });
  });
});
