/**
 * Updates that contend for one row on server PostgreSQL.
 *
 * An ordinary update merges its patch over the row it read. When another
 * session writes that row in between, the update must wait its turn, merge
 * into the row that is there now, and succeed. It must not fail, and it must
 * not replace the other session's change.
 *
 * Both halves force the interleaving instead of racing for it. A barrier
 * session holds the contended row, the writers start, and the barrier lets go
 * only once PostgreSQL reports every one of them waiting for a lock. By then
 * each writer that plans from an unlocked read has made that read.
 *
 * Skipped automatically when `POSTGRES_URL` is unset.
 */
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool, type PoolClient } from "pg";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { z } from "zod";

import {
  createAdapterStore,
  createStoreWithSchema,
  defineEdge,
  defineGraph,
  defineNode,
  partOf,
  TransactionOutcomeUnknownError,
} from "../../../src";
import { generatePostgresMigrationSQL } from "../../../src/backend/drizzle/ddl";
import { createPostgresBackend } from "../../../src/backend/postgres";
import type { StoreHooks } from "../../../src/store/types";
import { requireDefined } from "../../../src/utils/presence";
import { provisionPostgresTestDatabase } from "../../postgres-test-database";
import { runServerSuiteSetup } from "./server-suite-setup";

const TEST_DATABASE_URL = await provisionPostgresTestDatabase(import.meta.url);

const WRITERS = 24;
const CASE_TIMEOUT_MS = 45_000;
const POLL_INTERVAL_MS = 10;
const WRITER_NAMES = Array.from(
  { length: WRITERS },
  (_, index) => `writer${index}`,
);

const Item = defineNode("Item", {
  schema: z.object({
    peer: z.string().optional(),
    ...Object.fromEntries(
      WRITER_NAMES.map((name) => [name, z.number().optional()]),
    ),
  }),
});
const Whole = defineNode("Whole", { schema: z.object({}) });
const Part = defineNode("Part", { schema: z.object({}) });

const contendedProps = z.object({
  peer: z.string().optional(),
  mine: z.string().optional(),
  ...Object.fromEntries(
    WRITER_NAMES.map((name) => [name, z.number().optional()]),
  ),
});
const plain = defineEdge("plain", { schema: contendedProps });
/** A cardinality keeps every update of this kind off the atomic program. */
const constrained = defineEdge("constrained", { schema: contendedProps });
const memberOf = defineEdge("memberOf", { schema: contendedProps });

const graph = defineGraph({
  id: "contended-row-updates",
  nodes: {
    Item: { type: Item },
    Whole: { type: Whole },
    Part: { type: Part },
  },
  edges: {
    plain: { type: plain, from: [Item], to: [Item] },
    constrained: {
      type: constrained,
      from: [Item],
      to: [Item],
      cardinality: "one",
    },
    memberOf: {
      type: memberOf,
      from: [Part],
      to: [Whole],
      cardinality: "oneActive",
    },
  },
  ontology: [partOf(Part, Whole, { via: memberOf })],
});

type Row = Readonly<{
  props: Record<string, unknown>;
  version?: number;
  valid_to: Date | null;
  deleted_at: Date | null;
}>;

let pool: Pool | undefined;
let barrierPool: Pool | undefined;
/** Two copies of the package give different statements the same prepared name. */
let copyPool: Pool | undefined;

async function openStore(hooks?: StoreHooks) {
  const [store] = await createStoreWithSchema(
    graph,
    createPostgresBackend(drizzle(requireDefined(pool))),
    hooks === undefined ? {} : { hooks },
  );
  return store;
}

/** A store of the same graph that records history, beside the plain one. */
async function openHistoryStore() {
  const [store] = await createStoreWithSchema(
    graph,
    createPostgresBackend(drizzle(requireDefined(pool))),
    { history: true },
  );
  return store;
}
type ContendedStore = Awaited<ReturnType<typeof openStore>>;

async function readRow(
  table: "typegraph_nodes" | "typegraph_edges",
  id: string,
): Promise<Row> {
  const { rows } = await requireDefined(barrierPool).query<Row>(
    `SELECT * FROM ${table} WHERE id = $1`,
    [id],
  );
  return requireDefined(rows[0]);
}

async function untilWaiting(count: number): Promise<void> {
  const deadline = Date.now() + 20_000;
  for (;;) {
    const { rows } = await requireDefined(barrierPool).query<{ n: number }>(
      `SELECT count(*)::int AS n FROM pg_stat_activity
       WHERE datname = current_database() AND wait_event_type = 'Lock'`,
    );
    if (requireDefined(rows[0]).n >= count) return;
    if (Date.now() > deadline) {
      throw new Error(
        `Only ${requireDefined(rows[0]).n} of ${count} writers waited.`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
  }
}

/**
 * Starts `write` while a peer holds the row, runs the peer's own statement, and
 * commits the peer once `waiting` sessions wait for it.
 */
async function behindPeer<T>(
  peer: (client: PoolClient) => Promise<unknown>,
  waiting: number,
  write: () => Promise<T>,
): Promise<T> {
  const client = await requireDefined(barrierPool).connect();
  try {
    await client.query("BEGIN");
    await peer(client);
    const written = write();
    written.catch(() => {
      // Reported by the await below, after the peer let go.
    });
    try {
      await untilWaiting(waiting);
    } finally {
      await client.query("COMMIT");
    }
    return await written;
  } finally {
    client.release();
  }
}

function holdRow(table: "typegraph_nodes" | "typegraph_edges", id: string) {
  return (client: PoolClient) =>
    client.query(`SELECT 1 FROM ${table} WHERE id = $1 FOR UPDATE`, [id]);
}

/** The peer's own update of the row: one field no writer under test names. */
function peerPatch(id: string, assignments = "") {
  return (client: PoolClient) =>
    client.query(
      `UPDATE typegraph_edges
       SET props = props || '{"peer":"kept"}'::jsonb ${assignments}
       WHERE id = $1`,
      [id],
    );
}

/** The peer hard-deletes the edge and creates the same edge again. */
async function recreateEdge(client: PoolClient): Promise<void> {
  await client.query(
    `CREATE TEMP TABLE recreated ON COMMIT DROP AS
       SELECT * FROM typegraph_edges WHERE id = 'hot'`,
  );
  await client.query(`DELETE FROM typegraph_edges WHERE id = 'hot'`);
  await client.query(`INSERT INTO typegraph_edges SELECT * FROM recreated`);
}

/** An adapter as an application with the package installed twice loads it. */
async function importBackendFactoryCopy(): Promise<
  typeof createPostgresBackend
> {
  vi.resetModules();
  const copy = await import("../../../src/backend/postgres");
  expect(copy.createPostgresBackend).not.toBe(createPostgresBackend);
  return copy.createPostgresBackend;
}

/** The peer hard-deletes node `a` and creates the same node again. */
async function recreateNode(client: PoolClient): Promise<void> {
  await client.query(
    `CREATE TEMP TABLE recreated ON COMMIT DROP AS
       SELECT * FROM typegraph_nodes WHERE id = 'a'`,
  );
  await client.query(`DELETE FROM typegraph_nodes WHERE id = 'a'`);
  await client.query(`INSERT INTO typegraph_nodes SELECT * FROM recreated`);
}

describe.runIf(process.env["POSTGRES_URL"])("contended row updates", () => {
  let store: ContendedStore;

  beforeAll(async () => {
    const writers = new Pool({
      connectionString: TEST_DATABASE_URL,
      max: WRITERS + 2,
    });
    const copies = new Pool({ connectionString: TEST_DATABASE_URL, max: 2 });
    const barrier = new Pool({ connectionString: TEST_DATABASE_URL, max: 3 });
    await runServerSuiteSetup(
      "contended row updates",
      [writers, barrier, copies],
      async () => {
        await barrier.query(generatePostgresMigrationSQL());
        pool = writers;
        barrierPool = barrier;
        copyPool = copies;
      },
    );
  });

  beforeEach(async () => {
    await requireDefined(barrierPool).query(
      `TRUNCATE typegraph_nodes, typegraph_edges, typegraph_edge_claims`,
    );
    store = await openStore();
  });

  afterAll(async () => {
    await pool?.end();
    await barrierPool?.end();
    await copyPool?.end();
  });

  function items() {
    return store.nodes.Item.bulkCreate([
      { id: "a", props: {} },
      { id: "b", props: {} },
    ]).then(([a, b]) => ({ a: requireDefined(a), b: requireDefined(b) }));
  }

  async function hotEdge(props: Record<string, string> = {}) {
    const { a, b } = await items();
    await store.edges.plain.create(a, b, props, { id: "hot" });
    return { a, b };
  }

  const everyWriter = Object.fromEntries(
    WRITER_NAMES.map((name, index) => [name, index]),
  );

  describe(`${WRITERS} writers, each changing its own field of one node`, () => {
    const updates = {
      update: (name, index) =>
        store.nodes.Item.update("hot" as never, { [name]: index }),
      upsertById: (name, index) =>
        store.nodes.Item.upsertById("hot", { [name]: index }),
      "bulkUpsertById of existing rows": (name, index) =>
        store.nodes.Item.bulkUpsertById([
          { id: "hot", props: { [name]: index } },
          { id: `cold-${name}`, props: { [name]: index } },
        ]),
      "bulkUpsertById that also creates": (name, index) =>
        store.nodes.Item.bulkUpsertById([
          { id: "hot", props: { [name]: index } },
          { id: `new-${name}`, props: { [name]: index } },
        ]),
      "bulkUpsertById that also creates, in a caller's transaction": (
        name,
        index,
      ) =>
        store.transaction((tx) =>
          tx.nodes.Item.bulkUpsertById([
            { id: "hot", props: { [name]: index } },
            { id: `new-${name}`, props: { [name]: index } },
          ]),
        ),
      "update in a caller's transaction": (name, index) =>
        store.transaction((tx) =>
          tx.nodes.Item.update("hot" as never, { [name]: index }),
        ),
    } satisfies Record<
      string,
      (name: string, index: number) => Promise<unknown>
    >;

    it.each(Object.entries(updates))(
      "applies all of them: %s",
      async (_, update) => {
        await store.nodes.Item.bulkCreate([
          { id: "hot", props: {} },
          ...WRITER_NAMES.map((name) => ({ id: `cold-${name}`, props: {} })),
        ]);

        await behindPeer(holdRow("typegraph_nodes", "hot"), WRITERS, () =>
          Promise.all(WRITER_NAMES.map((name, index) => update(name, index))),
        );

        const row = await readRow("typegraph_nodes", "hot");
        expect(row.props).toEqual(everyWriter);
        expect(row.version).toBe(1 + WRITERS);
      },
      CASE_TIMEOUT_MS,
    );

    it(
      "fires each operation's hooks once",
      async () => {
        const started: string[] = [];
        const ended: string[] = [];
        const failed: unknown[] = [];
        const hooked = await openStore({
          onOperationStart: (context) => void started.push(context.operationId),
          onOperationEnd: (context) => void ended.push(context.operationId),
          onError: (_, error) => void failed.push(error),
        });
        await store.nodes.Item.create({}, { id: "hot" });

        await behindPeer(holdRow("typegraph_nodes", "hot"), WRITERS, () =>
          Promise.all(
            WRITER_NAMES.map((name, index) =>
              hooked.nodes.Item.update("hot" as never, { [name]: index }),
            ),
          ),
        );

        expect(failed).toEqual([]);
        expect(new Set(started).size).toBe(WRITERS);
        expect(started).toHaveLength(WRITERS);
        expect(ended.toSorted()).toEqual(started.toSorted());
      },
      CASE_TIMEOUT_MS,
    );
  });

  describe(`${WRITERS} writers, each changing its own field of one edge`, () => {
    const updates = {
      update: (name, index) =>
        store.edges.plain.update("hot" as never, { [name]: index }),
      "update that also states validTo": (name, index) =>
        store.edges.plain.update(
          "hot" as never,
          { [name]: index },
          { validTo: "2999-01-01T00:00:00.000Z" },
        ),
      "update of a kind with a cardinality": (name, index) =>
        store.edges.constrained.update("hot-constrained" as never, {
          [name]: index,
        }),
      "bulkUpsertById of existing rows": (name, index) =>
        store.edges.plain.bulkUpsertById([
          { id: "hot", ...ends, props: { [name]: index } },
          { id: `cold-${name}`, ...ends, props: { [name]: index } },
        ]),
      "bulkUpsertById that also creates": (name, index) =>
        store.edges.plain.bulkUpsertById([
          { id: "hot", ...ends, props: { [name]: index } },
          { id: `new-${name}`, ...ends, props: { [name]: index } },
        ]),
      "bulkUpsertById that also creates, in a caller's transaction": (
        name,
        index,
      ) =>
        store.transaction((tx) =>
          tx.edges.plain.bulkUpsertById([
            { id: "hot", ...ends, props: { [name]: index } },
            { id: `new-${name}`, ...ends, props: { [name]: index } },
          ]),
        ),
      "update in a caller's transaction": (name, index) =>
        store.transaction((tx) =>
          tx.edges.plain.update("hot" as never, { [name]: index }),
        ),
    } satisfies Record<
      string,
      (name: string, index: number) => Promise<unknown>
    >;
    const ends = {
      from: { kind: "Item", id: "a" },
      to: { kind: "Item", id: "b" },
    } as const;

    it.each(Object.entries(updates))(
      "applies all of them: %s",
      async (title, update) => {
        const { a, b } = await items();
        await store.edges.plain.bulkCreate([
          { id: "hot", from: a, to: b },
          ...WRITER_NAMES.map((name) => ({
            id: `cold-${name}`,
            from: a,
            to: b,
          })),
        ]);
        await store.edges.constrained.create(
          a,
          b,
          {},
          { id: "hot-constrained" },
        );
        const hot = title.includes("cardinality") ? "hot-constrained" : "hot";

        await behindPeer(holdRow("typegraph_edges", hot), WRITERS, () =>
          Promise.all(WRITER_NAMES.map((name, index) => update(name, index))),
        );

        const row = await readRow("typegraph_edges", hot);
        expect(row.props).toEqual(everyWriter);
      },
      CASE_TIMEOUT_MS,
    );
  });

  describe("an edge write planned before a peer's update committed", () => {
    it("keeps a plain peer's change when a history store updates", async () => {
      await hotEdge();
      const recording = await openHistoryStore();

      await behindPeer(peerPatch("hot"), 1, () =>
        recording.edges.plain.update("hot" as never, { mine: "x" }),
      );

      const row = await readRow("typegraph_edges", "hot");
      expect(row.props).toEqual({ mine: "x", peer: "kept" });
    });

    it("updates the edge a peer deleted and created again: history store", async () => {
      await hotEdge({ peer: "kept" });
      const recording = await openHistoryStore();

      await behindPeer(recreateEdge, 1, () =>
        recording.edges.plain.update("hot" as never, { mine: "x" }),
      );

      const row = await readRow("typegraph_edges", "hot");
      expect(row.props).toEqual({ mine: "x", peer: "kept" });
    });

    it("updates the edge a peer deleted and created again: plain store", async () => {
      await hotEdge({ peer: "kept" });

      await behindPeer(recreateEdge, 1, () =>
        store.edges.plain.update(
          "hot" as never,
          { mine: "x" },
          { clearValidTo: true },
        ),
      );

      const row = await readRow("typegraph_edges", "hot");
      expect(row.props).toEqual({ mine: "x", peer: "kept" });
    });

    it("keeps the peer's change when it clears validTo", async () => {
      await hotEdge();
      await store.edges.plain.update(
        "hot" as never,
        {},
        {
          validTo: "2999-01-01T00:00:00.000Z",
        },
      );

      await behindPeer(peerPatch("hot"), 1, () =>
        store.edges.plain.update(
          "hot" as never,
          { mine: "x" },
          { clearValidTo: true },
        ),
      );

      const row = await readRow("typegraph_edges", "hot");
      expect(row.props).toEqual({ mine: "x", peer: "kept" });
      expect(row.valid_to).toBeNull();
    });

    it("keeps the peer's change when both revive the edge", async () => {
      const { a, b } = await hotEdge();
      await store.edges.plain.delete("hot" as never);

      await behindPeer(peerPatch("hot", ", deleted_at = NULL"), 1, () =>
        store.edges.plain.bulkUpsertById([
          { id: "hot", from: a, to: b, props: { mine: "x" } },
        ]),
      );

      const row = await readRow("typegraph_edges", "hot");
      expect(row.props).toEqual({ mine: "x", peer: "kept" });
      expect(row.deleted_at).toBeNull();
    });

    it("keeps the peer's change when getOrCreateByEndpoints updates", async () => {
      const { a, b } = await hotEdge();

      await behindPeer(peerPatch("hot"), 1, () =>
        store.edges.plain.getOrCreateByEndpoints(
          a,
          b,
          { mine: "x" },
          { ifExists: "update" },
        ),
      );

      const row = await readRow("typegraph_edges", "hot");
      expect(row.props).toEqual({ mine: "x", peer: "kept" });
    });

    it("keeps the peer's change when a reparent ends the edge", async () => {
      const first = await store.nodes.Whole.create({}, { id: "w1" });
      const second = await store.nodes.Whole.create({}, { id: "w2" });
      const part = await store.nodes.Part.create({}, { id: "p" });
      await store.edges.memberOf.create(part, first, {}, { id: "hot" });

      await behindPeer(peerPatch("hot"), 1, () =>
        store.nodes.Part.reparent(part.id, { whole: second }),
      );

      const row = await readRow("typegraph_edges", "hot");
      expect(row.props).toEqual({ peer: "kept" });
      expect(row.valid_to).not.toBeNull();
    });
  });

  // The batch waits for `a`, finds it gone and holds `b`. The new `a` sorts
  // below `b`, so only a fresh transaction can lock both in order.
  it.each([
    {
      handle: "was not read",
      adapter: "this copy of the package",
      readsHandle: false,
      expected: { attempts: 2, error: undefined, saved: { peer: "batch" } },
    },
    ...["this copy of the package", "another copy"].map((adapter) => ({
      handle: "was read",
      adapter,
      readsHandle: true,
      expected: {
        attempts: 1,
        error: {
          name: TransactionOutcomeUnknownError.name,
          details: { reason: "native-handle-released", conflict: true },
        },
        saved: {},
      },
    })),
  ])(
    "asks for a fresh transaction when a lower row comes back, and the raw handle $handle (adapter from $adapter)",
    async ({ adapter, readsHandle, expected }) => {
      await items();
      // The Store raises the request; the adapter has to recognize it.
      const openBackend =
        adapter === "another copy" ?
          await importBackendFactoryCopy()
        : createPostgresBackend;
      const adapterStore = createAdapterStore(
        graph,
        openBackend(
          drizzle(requireDefined(adapter === "another copy" ? copyPool : pool)),
        ),
      );
      let attempts = 0;

      const failure: unknown = await behindPeer(recreateNode, 1, () =>
        adapterStore
          .transaction(
            async (tx) => {
              attempts += 1;
              if (readsHandle) Reflect.get(tx, "sql");
              await tx.nodes.Item.bulkUpsertById([
                { id: "a", props: { peer: "batch" } },
                { id: "b", props: { peer: "batch" } },
              ]);
            },
            { retry: { attempts: 2 } },
          )
          .catch((error: unknown) => error),
      );

      const { props: saved } = await readRow("typegraph_nodes", "b");
      // By shape: the other copy raises an error class of its own.
      const error =
        failure === undefined ? undefined : (
          {
            name: Reflect.get(failure as object, "name") as unknown,
            details: Reflect.get(failure as object, "details") as unknown,
          }
        );
      expect({ attempts, error, saved }).toEqual(expected);
    },
  );

  it("does not deadlock bulk updates that name the same rows in opposite orders", async () => {
    await items();
    const ids = ["e1", "e2", "e3", "e4"];
    const ends = {
      from: { kind: "Item", id: "a" },
      to: { kind: "Item", id: "b" },
    } as const;
    await store.edges.plain.bulkCreate(ids.map((id) => ({ id, ...ends })));

    await behindPeer(holdRow("typegraph_edges", "e1"), 1, () =>
      Promise.all(
        WRITER_NAMES.map((name, index) =>
          store.edges.plain.bulkUpsertById(
            (index % 2 === 0 ? ids : ids.toReversed()).map((id) => ({
              id,
              ...ends,
              props: { [name]: index },
              validTo: "2999-01-01T00:00:00.000Z",
            })),
          ),
        ),
      ),
    );

    for (const id of ids) {
      const row = await readRow("typegraph_edges", id);
      expect(row.props).toEqual(everyWriter);
    }
  });
});
