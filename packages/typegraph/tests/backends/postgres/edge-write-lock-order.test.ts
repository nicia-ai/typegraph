/**
 * Every write of several edges locks them in id order before it changes one.
 *
 * Two writes of the same edges that lock them in different orders deadlock:
 * each can hold a row the other waits for. `specs/LockOrder.tla` proves that
 * one order for all of them does not. This suite observes the order each write
 * takes, instead of racing two writers and hoping for the crossing: another
 * session holds the edge with the lowest id, and once the write waits for that
 * row it must hold none of the others.
 *
 * The edges are stored in the reverse of id order, and the writer's sessions
 * have no plain index scan, so a statement that locks rows where its scan
 * finds them reaches the lowest id last.
 */
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";

import {
  asEdgeId,
  asNodeId,
  createStoreWithSchema,
  defineEdge,
  defineGraph,
  defineNode,
} from "../../../src";
import { createPostgresBackend } from "../../../src/backend/postgres";
import { requireDefined } from "../../../src/utils/presence";
import { provisionPostgresTestDatabase } from "../../postgres-test-database";
import { runServerSuiteSetup } from "./server-suite-setup";

const TEST_DATABASE_URL = await provisionPostgresTestDatabase(import.meta.url);

const WRITER_APPLICATION = "typegraph-edge-write-order";
const EDGE_COUNT = 70;
const OBSERVATION_TIMEOUT_MS = 10_000;
const POLL_INTERVAL_MS = 10;

const Item = defineNode("Item", { schema: z.object({ label: z.string() }) });
const links = defineEdge("links", { schema: z.object({ weight: z.number() }) });
const graph = defineGraph({
  id: "edge-write-lock-order",
  nodes: { Item: { type: Item, onDelete: "cascade" } },
  edges: { links: { type: links, from: [Item], to: [Item] } },
});

function openStore(pool: Pool, maxBindParameters: number | undefined) {
  return createStoreWithSchema(
    graph,
    createPostgresBackend(drizzle(pool), {
      vector: false,
      ...(maxBindParameters === undefined ?
        {}
      : { capabilities: { maxBindParameters } }),
    }),
  );
}

type Store = Awaited<ReturnType<typeof openStore>>[0];

type StoredEdges = Readonly<{
  hub: string;
  /** In the order they are stored in: from the highest id to the lowest. */
  edges: readonly Readonly<{
    id: string;
    from: Readonly<{ kind: "Item"; id: string }>;
    to: Readonly<{ kind: "Item"; id: string }>;
    props: Readonly<{ weight: number }>;
  }>[];
}>;

const WRITES = {
  "edge bulkUpsertById": (store: Store, { edges }: StoredEdges) =>
    store.edges.links.bulkUpsertById(
      edges.map((edge) => ({ ...edge, props: { weight: 1 } })),
    ),
  "edge bulkUpsertById that also creates": (
    store: Store,
    { hub, edges }: StoredEdges,
  ) =>
    store.edges.links.bulkUpsertById(
      [...edges, { ...requireDefined(edges[0]), id: `${hub}-created` }].map(
        (edge) => ({
          ...edge,
          props: { weight: 1 },
        }),
      ),
    ),
  "edge bulkDelete": (store: Store, { edges }: StoredEdges) =>
    store.edges.links.bulkDelete(
      edges.map((edge) => asEdgeId<typeof links>(edge.id)),
    ),
  "edge bulkDelete in a transaction": (store: Store, { edges }: StoredEdges) =>
    store.transaction((tx) =>
      tx.edges.links.bulkDelete(
        edges.map((edge) => asEdgeId<typeof links>(edge.id)),
      ),
    ),
  "edge bulkHardDelete": (store: Store, { edges }: StoredEdges) =>
    store.edges.links.bulkHardDelete(
      edges.map((edge) => asEdgeId<typeof links>(edge.id)),
    ),
  "node delete": (store: Store, { hub }: StoredEdges) =>
    store.nodes.Item.delete(asNodeId<typeof Item>(hub)),
  "node hardDelete": (store: Store, { hub }: StoredEdges) =>
    store.nodes.Item.hardDelete(asNodeId<typeof Item>(hub)),
  "node bulkHardDelete": (store: Store, { hub }: StoredEdges) =>
    store.nodes.Item.bulkHardDelete([asNodeId<typeof Item>(hub)]),
} as const satisfies Record<
  string,
  (store: Store, stored: StoredEdges) => Promise<unknown>
>;

const BIND_LIMITS = [
  { statements: "one statement", maxBindParameters: undefined },
  { statements: "several statements", maxBindParameters: 64 },
] as const;

describe.runIf(process.env["POSTGRES_URL"])("edge write lock order", () => {
  let writer: Pool;
  let observer: Pool;
  let nextHub = 0;

  beforeAll(async () => {
    writer = new Pool({
      connectionString: TEST_DATABASE_URL,
      max: 2,
      application_name: WRITER_APPLICATION,
      options: "-c enable_indexscan=off -c enable_indexonlyscan=off",
    });
    observer = new Pool({ connectionString: TEST_DATABASE_URL, max: 2 });
    await runServerSuiteSetup(
      "edge-write-lock-order",
      [writer, observer],
      async () => {
        const backend = createPostgresBackend(drizzle(observer), {
          vector: false,
        });
        await backend.bootstrapTables?.();
      },
    );
  });

  afterAll(async () => {
    await writer.end();
    await observer.end();
  });

  async function storeEdges(store: Store): Promise<StoredEdges> {
    nextHub += 1;
    const hub = `hub${nextHub}`;
    const others = Array.from(
      { length: EDGE_COUNT },
      (_, index) => `${hub}-${String(index).padStart(2, "0")}`,
    );
    await store.nodes.Item.bulkCreate(
      [hub, ...others].map((id) => ({ id, props: { label: id } })),
    );
    const edges = others
      .map((id) => ({
        id: `${id}-edge`,
        from: { kind: "Item" as const, id: hub },
        to: { kind: "Item" as const, id },
        props: { weight: 0 },
      }))
      .toReversed();
    // One at a time: a batch may store its rows in another order.
    for (const edge of edges)
      await store.edges.links.create(edge.from, edge.to, edge.props, {
        id: edge.id,
      });
    return { hub, edges };
  }

  async function waitUntilWriterWaits(write: Promise<unknown>): Promise<void> {
    const settled = write.then(
      () => "settled",
      () => "settled",
    );
    const deadline = Date.now() + OBSERVATION_TIMEOUT_MS;
    while (Date.now() < deadline) {
      const waiting = await observer.query(
        `SELECT 1 FROM pg_stat_activity
         WHERE datname = current_database() AND application_name = $1
           AND wait_event_type = 'Lock'`,
        [WRITER_APPLICATION],
      );
      if (waiting.rowCount === 1) return;
      const outcome = await Promise.race([
        settled,
        new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS)),
      ]);
      if (outcome === "settled")
        throw new Error("The write finished without waiting for the held edge");
    }
    throw new Error("The write never waited for the held edge");
  }

  describe.each(BIND_LIMITS)("in $statements", ({ maxBindParameters }) => {
    it.each(Object.entries(WRITES))("%s", async (name, write) => {
      const [store] = await openStore(writer, maxBindParameters);
      const stored = await storeEdges(store);
      const ids = stored.edges.map((edge) => edge.id);
      const lowest = requireDefined(ids.at(-1));

      const holder = await observer.connect();
      try {
        await holder.query("BEGIN");
        await holder.query(
          "SELECT 1 FROM typegraph_edges WHERE id = $1 FOR UPDATE",
          [lowest],
        );
        const written = write(store, stored);
        await waitUntilWriterWaits(written);

        const free = await observer.query<{ id: string }>(
          `SELECT id FROM typegraph_edges WHERE id = ANY($1)
           FOR UPDATE SKIP LOCKED`,
          [ids],
        );
        await holder.query("COMMIT");
        await written;

        expect(free.rows.map((row) => row.id).toSorted()).toEqual(
          ids.filter((id) => id !== lowest).toSorted(),
        );
      } finally {
        // Ends the transaction when an assertion or a write failed inside it.
        await holder.query("ROLLBACK");
        holder.release();
      }

      const remaining = await observer.query<{ weight: number }>(
        `SELECT (props->>'weight')::int AS weight FROM typegraph_edges
         WHERE id = ANY($1) AND deleted_at IS NULL`,
        [ids],
      );
      expect(remaining.rows.map((row) => row.weight)).toEqual(
        name.startsWith("edge bulkUpsertById") ? ids.map(() => 1) : [],
      );
    });
  });
});
