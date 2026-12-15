/**
 * Full-chunk edge soft/hard delete against the bind budget.
 *
 * `deleteEdgesBatch` / `hardDeleteEdgesBatch` chunk their id lists on the
 * connection's bound-parameter budget so a single UPDATE/DELETE never exceeds
 * it. A cascade node delete routes EVERY connected edge through those batch
 * members, so an off-by-one at a chunk boundary would strand edges past the
 * first chunk.
 *
 * The budget is pinned deliberately small via a capability override. It MUST
 * be passed at backend CONSTRUCTION — chunk sizes are frozen there
 * (computeSqliteBatchChunkSizes), so patching `backend.capabilities`
 * afterwards is a no-op that would make every case fit one chunk and pass
 * vacuously. Each edge count is placed exactly on a chunk boundary (one full
 * chunk, one under, one over, and an exact multiple) so a boundary regression
 * has nowhere to hide.
 *
 * The local SQLite engine itself accepts far more binds than the pinned
 * budget, so an oversized statement still runs and removes every edge. Each
 * case therefore also records every statement the delete prepares on the
 * connection and asserts its bind count stays within the budget: that, not
 * the surviving rows, is what catches a chunk sized one id too large.
 */
import { type SQL } from "drizzle-orm";
import { SQLiteSyncDialect } from "drizzle-orm/sqlite-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { defineEdge, defineGraph, defineNode } from "../src";
import type { AnySqliteDatabase } from "../src/backend/drizzle/execution/sqlite-execution";
import { createSqliteBackend } from "../src/backend/drizzle/sqlite";
import { createLocalSqliteBackend } from "../src/backend/sqlite/local";
import {
  D1_MAX_BIND_PARAMETERS,
  type GraphBackend,
} from "../src/backend/types";
import { createInitializedStore } from "./test-utils";

const GRAPH_ID = "edge_delete_bind_budget";

// A tiny per-statement bind budget: a handful of connected edges then spans
// several delete chunks.
const MAX_BIND_PARAMETERS = 5;

// Mirrors the chunk math in operation-backend-core.ts:
//   getEdgesChunkSize  = maxBind - 1              (the graph_id bind)
//   soft-delete chunk  = getEdgesChunkSize - 1    (+ the deleted_at bind)
//   hard-delete chunk  = getEdgesChunkSize        (no extra bind)
const SOFT_DELETE_CHUNK = MAX_BIND_PARAMETERS - 2;
const HARD_DELETE_CHUNK = MAX_BIND_PARAMETERS - 1;

const Person = defineNode("Person", {
  schema: z.object({ name: z.string() }),
});

const knows = defineEdge("knows", { schema: z.object({}) });

const graph = defineGraph({
  id: GRAPH_ID,
  nodes: { Person: { type: Person, onDelete: "cascade" } },
  edges: { knows: { type: knows, from: [Person], to: [Person] } },
});

const openBackends: GraphBackend[] = [];

afterEach(async () => {
  await Promise.all(openBackends.splice(0).map((backend) => backend.close()));
});

/**
 * A store on a backend whose bound-parameter budget is fixed at construction
 * — the only way to make the chunk math observable (see the file header).
 */
async function createBudgetedStore() {
  const { backend, db } = createLocalSqliteBackend({
    capabilities: { maxBindParameters: MAX_BIND_PARAMETERS },
  });
  openBackends.push(backend);
  const store = await createInitializedStore(graph, backend);
  const { $client: client } = db as unknown as Readonly<{
    $client: SqliteClient;
  }>;
  return { backend, store, client };
}

/** The one member of the driver client the bind assertion observes. */
interface SqliteClient {
  prepare: (source: string) => unknown;
}

/**
 * Runs `operation` while recording every statement it prepares on `client`,
 * and asserts each one that binds an id list (`IN (...)`, the statements the
 * chunking sizes) stays within the pinned budget. Fixed-shape statements such
 * as the cascade's connected-edge read bind a constant number of parameters
 * the budget does not govern. Asserts at least one chunked DELETE or
 * soft-delete UPDATE was prepared, so a case that never reached the delete
 * cannot pass on an empty record.
 */
async function expectWithinBindBudget(
  client: SqliteClient,
  operation: () => Promise<unknown>,
): Promise<void> {
  const prepared = vi.spyOn(client, "prepare");
  let statements: readonly string[];
  try {
    await operation();
  } finally {
    // Read before restoring: `mockRestore` also clears the recorded calls.
    statements = prepared.mock.calls.map(([source]) => source);
    prepared.mockRestore();
  }
  const chunked = statements.filter((source) => /\bIN \(/.test(source));
  expect(chunked.some((source) => /\b(?:DELETE|UPDATE)\b/.test(source))).toBe(
    true,
  );
  const overBudget = chunked.filter(
    (source) => (source.match(/\?/g)?.length ?? 0) > MAX_BIND_PARAMETERS,
  );
  expect(overBudget).toEqual([]);
}

type BudgetedStore = Awaited<ReturnType<typeof createBudgetedStore>>["store"];

/**
 * Creates one hub with `edgeCount` outgoing `knows` edges to fresh targets.
 * Returns the hub and every edge id so the delete can be checked exhaustively.
 */
async function seedHub(
  store: BudgetedStore,
  hubKey: string,
  edgeCount: number,
) {
  const hub = await store.nodes.Person.create(
    { name: hubKey },
    { id: `${hubKey}-hub` },
  );
  const edgeIds: string[] = [];
  for (let index = 0; index < edgeCount; index += 1) {
    const target = await store.nodes.Person.create(
      { name: `${hubKey}-target-${index}` },
      { id: `${hubKey}-target-${index}` },
    );
    const edge = await store.edges.knows.create(hub, target, {});
    edgeIds.push(edge.id);
  }
  return { hubId: hub.id, edgeIds };
}

/**
 * Asserts the cascade removed every connected edge — none stranded at a chunk
 * boundary. `findEdgesConnectedTo` (which filters `deleted_at IS NULL`) must be
 * empty, and each edge id must be individually non-live (hard: row gone; soft:
 * `deleted_at` set).
 */
async function expectAllEdgesGone(
  backend: GraphBackend,
  hubId: string,
  edgeIds: readonly string[],
): Promise<void> {
  const connected = await backend.findEdgesConnectedTo({
    graphId: GRAPH_ID,
    nodeKind: "Person",
    nodeId: hubId,
  });
  expect(connected, `${edgeIds.length} edges must all be removed`).toHaveLength(
    0,
  );
  // Belt-and-suspenders per edge id: a hard delete removes the row; a soft
  // delete sets deleted_at. Neither may leave the edge live.
  for (const edgeId of edgeIds) {
    const row = await backend.getEdge(GRAPH_ID, edgeId);
    const live = row !== undefined && row.deleted_at === undefined;
    expect(live, `edge ${edgeId} must not survive the cascade`).toBe(false);
  }
}

type ChunkShape = Readonly<{ label: string; edgeCount: number }>;

/** Edge counts placed exactly on the boundaries of a chunk of size `chunk`. */
function boundaryShapes(chunk: number): readonly ChunkShape[] {
  return [
    { label: "exactly one full chunk", edgeCount: chunk },
    { label: "one under a chunk boundary", edgeCount: 2 * chunk - 1 },
    { label: "one over a chunk boundary", edgeCount: 2 * chunk + 1 },
    { label: "an exact multiple of the chunk", edgeCount: 2 * chunk },
  ];
}

describe("cascade edge delete honors the bind budget", () => {
  // A soft node delete tombstones only the node; every connected edge is
  // removed SOLELY through `deleteEdgesBatch` under cascade enforcement. So the
  // end-to-end node cascade isolates the batch member — a chunk-boundary bug
  // strands edges observably.
  describe("soft cascade node delete (routes through deleteEdgesBatch)", () => {
    for (const shape of boundaryShapes(SOFT_DELETE_CHUNK)) {
      it(`removes all edges — ${shape.label} (${shape.edgeCount} edges, chunk ${SOFT_DELETE_CHUNK})`, async () => {
        const { backend, store, client } = await createBudgetedStore();
        const { hubId, edgeIds } = await seedHub(
          store,
          `soft-${shape.edgeCount}`,
          shape.edgeCount,
        );

        await expectWithinBindBudget(client, () =>
          store.nodes.Person.delete(hubId),
        );

        await expectAllEdgesGone(backend, hubId, edgeIds);
      });
    }
  });

  // A NODE hard delete also removes connected edges through `hardDeleteNode`'s
  // single by-node cascade, which would mask a `hardDeleteEdgesBatch`
  // chunk-boundary bug. To stay discriminating we drive the batch member
  // directly — the exact call `enforceNodeDeleteBehavior` makes for a
  // `cascade` / `disconnect` HARD delete.
  describe("hardDeleteEdgesBatch (driven directly)", () => {
    for (const shape of boundaryShapes(HARD_DELETE_CHUNK)) {
      it(`removes all edges — ${shape.label} (${shape.edgeCount} edges, chunk ${HARD_DELETE_CHUNK})`, async () => {
        const { backend, store, client } = await createBudgetedStore();
        const { hubId, edgeIds } = await seedHub(
          store,
          `hard-${shape.edgeCount}`,
          shape.edgeCount,
        );

        const hardDeleteEdgesBatch = backend.hardDeleteEdgesBatch;
        if (hardDeleteEdgesBatch === undefined) {
          throw new Error("backend must expose hardDeleteEdgesBatch");
        }
        await expectWithinBindBudget(client, () =>
          hardDeleteEdgesBatch({
            graphId: GRAPH_ID,
            ids: [...edgeIds],
          }),
        );

        await expectAllEdgesGone(backend, hubId, edgeIds);
      });
    }
  });
});

describe("collection bulkHardDelete honors the bind budget", () => {
  // The collection states its kind, which costs the batch DELETE one bind:
  // its chunk is one id smaller than the kind-blind cascade's. Both the
  // resolution read and the delete must slice on that budget, or an id past
  // the first chunk is either refused by the engine or stranded.
  const KIND_SCOPED_HARD_DELETE_CHUNK = HARD_DELETE_CHUNK - 1;
  // MUTATION CHECK: drop the kind's bind from the hard-delete chunk size in
  // `operation-backend-core.ts` — every shape holding more ids than one
  // chunk then emits a DELETE one bind over the budget and fails the bind
  // assertion. The exactly-one-chunk shape cannot exceed it either way.
  for (const shape of boundaryShapes(KIND_SCOPED_HARD_DELETE_CHUNK)) {
    it(`removes every edge — ${shape.label} (${shape.edgeCount} edges, chunk ${KIND_SCOPED_HARD_DELETE_CHUNK})`, async () => {
      const { backend, store, client } = await createBudgetedStore();
      const { hubId, edgeIds } = await seedHub(
        store,
        `bulk-hard-${shape.edgeCount}`,
        shape.edgeCount,
      );

      await expectWithinBindBudget(client, () =>
        store.edges.knows.bulkHardDelete(edgeIds as never),
      );

      await expectAllEdgesGone(backend, hubId, edgeIds);
      for (const edgeId of edgeIds) {
        expect(await backend.getEdge(GRAPH_ID, edgeId)).toBeUndefined();
      }
    });
  }
});

describe("kind-scoped edge delete honors the D1 bind budget", () => {
  it("reserves and carries the asserted kind for soft and hard chunks", async () => {
    const dialect = new SQLiteSyncDialect();
    // An async driver's `run` and `all` return Drizzle's lazy SQLiteRaw,
    // which starts the statement when `execute` is called.
    const run = vi.fn((_query: SQL) => ({ execute: () => Promise.resolve() }));
    // The hard delete returns the ids it removed, so it runs through `all`.
    const all = vi.fn((_query: SQL) => ({
      execute: () => Promise.resolve([]),
    }));
    const db = {
      $client: {},
      session: { constructor: { name: "SQLiteD1Session" } },
      dialect: {
        sqlToQuery(query: SQL) {
          return dialect.sqlToQuery(query);
        },
      },
      all,
      get: vi.fn(() => Promise.resolve(undefined)),
      run,
    } as unknown as AnySqliteDatabase;
    const backend = createSqliteBackend(db);
    const ids = Array.from(
      { length: D1_MAX_BIND_PARAMETERS - 1 },
      (_, index) => `edge-${index}`,
    );
    const deleteEdgesBatch = backend.deleteEdgesBatch;
    const hardDeleteEdgesBatch = backend.hardDeleteEdgesBatch;
    if (deleteEdgesBatch === undefined || hardDeleteEdgesBatch === undefined) {
      throw new Error("D1 backend must expose both edge delete batch ports");
    }

    await deleteEdgesBatch({
      graphId: GRAPH_ID,
      ids,
      kind: "knows",
    });
    await hardDeleteEdgesBatch({
      graphId: GRAPH_ID,
      ids,
      kind: "knows",
    });

    expect(run).toHaveBeenCalledTimes(2);
    expect(all).toHaveBeenCalledTimes(2);
    for (const [query] of [...run.mock.calls, ...all.mock.calls]) {
      const compiled = dialect.sqlToQuery(query);
      expect(compiled.params.length).toBeLessThanOrEqual(
        D1_MAX_BIND_PARAMETERS,
      );
      expect(compiled.sql).toContain('"kind" = ?');
    }
  });
});
