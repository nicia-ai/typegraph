/**
 * Every write that takes several uniqueness claims takes them in one order:
 * claims on an axis that kinds share, then claims of the kind's own axis, each
 * by target (`compareClaimAcquisitions`). `specs/LockOrder.tla` shows that one
 * order cannot deadlock (`LockOrderNodeRestores.cfg`) and that either half of
 * it missing can.
 *
 * As in `edge-write-lock-order.test.ts`, the order is observed rather than
 * raced: another session holds one claim row, and once the write waits for that
 * row it must hold none of the claims that come after it.
 *
 * A call that makes several writes takes the claims of all of them in that one
 * order, whichever node each belongs to. The cases that split `value` over two
 * writes, of two nodes or of one, give the first the claim that comes last.
 *
 * The rows come before the claims, in id order, also when a set names an id
 * twice: with the row of the lowest id held, the write holds no other row.
 *
 * MUTATION CHECK: `claimsToReserve` (node-operations.ts) answering with no
 * claims makes each of those cases fail.
 *
 * The constraints are declared in another order than they are taken in, and the
 * shared one has neither the first name nor an axis of its own, so declaration
 * order and target order alone both differ from the order expected here.
 */
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool, type PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";

import {
  asNodeId,
  createStoreWithSchema,
  defineGraph,
  defineNode,
  subClassOf,
} from "../../../src";
import { createPostgresBackend } from "../../../src/backend/postgres";
import { provisionPostgresTestDatabase } from "../../postgres-test-database";
import { runServerSuiteSetup } from "./server-suite-setup";

const TEST_DATABASE_URL = await provisionPostgresTestDatabase(import.meta.url);

const WRITER_APPLICATION = "typegraph-claim-order";
const OBSERVATION_TIMEOUT_MS = 10_000;
const POLL_INTERVAL_MS = 10;

const schema = z.object({ a: z.string(), m: z.string(), z: z.string() });
const Asset = defineNode("Asset", { schema });
const Vehicle = defineNode("Vehicle", { schema });
const shared = {
  name: "m_shared",
  fields: ["m"],
  scope: "kindWithSubClasses",
  collation: "binary",
} as const;
const own = (field: "a" | "z") =>
  ({
    name: `${field}_own`,
    fields: [field],
    scope: "kind",
    collation: "binary",
  }) as const;
const graph = defineGraph({
  id: "claim-acquisition-order",
  nodes: {
    Asset: { type: Asset, unique: [own("z"), own("a"), shared] },
    Vehicle: { type: Vehicle, unique: [shared] },
  },
  edges: {},
  ontology: [subClassOf(Vehicle, Asset)],
});

/** The constraints, in the order every write must take their claims. */
const ACQUISITION_ORDER = ["m_shared", "a_own", "z_own"] as const;

function openStore(pool: Pool, history: boolean) {
  return createStoreWithSchema(
    graph,
    createPostgresBackend(drizzle(pool), { vector: false }),
    { history },
  );
}
type Store = Awaited<ReturnType<typeof openStore>>[0];
type Write = (store: Store, id: string, value: string) => Promise<unknown>;

const propsOf = (value: string) => ({ a: value, m: value, z: value });
const other = (id: string) => ({
  id: `${id}-other`,
  props: propsOf(`${id}-other`),
});

/** Of the claims of `value`, those that come first in the order. */
const leading = (id: string, value: string) => ({
  a: value,
  m: value,
  z: `${id}-leading`,
});
/** The claim of `value` that comes last, which the other node takes. */
const last = (id: string, value: string) => ({
  ...propsOf(`${id}-last`),
  z: value,
});

/** Each takes all three claims of `value`, for the node `id` unless split. */
const WRITES: Readonly<
  Record<string, Readonly<{ stored: "none" | "deleted" | "live"; run: Write }>>
> = {
  "a create": {
    stored: "none",
    run: (store, id, value) => store.nodes.Asset.create(propsOf(value), { id }),
  },
  "a create in a transaction": {
    stored: "none",
    run: (store, id, value) =>
      store.transaction((tx) => tx.nodes.Asset.create(propsOf(value), { id })),
  },
  "a batch of creates": {
    stored: "none",
    run: (store, id, value) =>
      store.nodes.Asset.bulkCreate([{ id, props: propsOf(value) }, other(id)]),
  },
  "an update": {
    stored: "live",
    run: (store, id, value) =>
      store.nodes.Asset.update(asNodeId(id), propsOf(value)),
  },
  "a batch of updates": {
    stored: "live",
    run: (store, id, value) =>
      store.nodes.Asset.bulkUpsertById([
        { id, props: propsOf(value) },
        other(id),
      ]),
  },
  "a restore": {
    stored: "deleted",
    run: (store, id, value) => store.nodes.Asset.upsertById(id, propsOf(value)),
  },
  "a restore in a transaction": {
    stored: "deleted",
    run: (store, id, value) =>
      store.transaction((tx) => tx.nodes.Asset.upsertById(id, propsOf(value))),
  },
  "a batch of restores": {
    stored: "deleted",
    run: (store, id, value) =>
      store.nodes.Asset.bulkUpsertById([
        { id, props: propsOf(value) },
        other(id),
      ]),
  },
  "a batch that creates one node and restores another": {
    stored: "deleted",
    run: (store, id, value) =>
      store.nodes.Asset.bulkUpsertById([
        { id: `${id}-new`, props: last(id, value) },
        { id, props: leading(id, value) },
      ]),
  },
  "a batch that creates one node and updates another": {
    stored: "live",
    run: (store, id, value) =>
      store.nodes.Asset.bulkUpsertById([
        { id: `${id}-new`, props: last(id, value) },
        { id, props: leading(id, value) },
      ]),
  },
  "a replacement batch that creates one node and restores another": {
    stored: "deleted",
    run: (store, id, value) =>
      store.nodes.Asset.bulkReplaceById([
        { id: `${id}-new`, props: last(id, value) },
        { id, props: leading(id, value) },
      ]),
  },
  "a batch of creates, one of a deleted node": {
    stored: "deleted",
    run: (store, id, value) =>
      store.nodes.Asset.bulkCreate([
        { id: `${id}-new`, props: last(id, value) },
        { id, props: leading(id, value) },
      ]),
  },
  "a batch of inserts, one of a deleted node": {
    stored: "deleted",
    run: (store, id, value) =>
      store.nodes.Asset.bulkInsert([
        { id: `${id}-new`, props: last(id, value) },
        { id, props: leading(id, value) },
      ]),
  },
  "a node restored and then updated by one batch": {
    stored: "deleted",
    run: (store, id, value) =>
      store.nodes.Asset.bulkUpsertById([
        { id, props: last(id, value) },
        { id, props: leading(id, value) },
      ]),
  },
  "a node created and then updated by one batch": {
    stored: "none",
    run: (store, id, value) =>
      store.nodes.Asset.bulkUpsertById([
        { id, props: last(id, value) },
        { id, props: leading(id, value) },
      ]),
  },
  // A repeated id makes the set's order matter, so it is written row by row.
  "a set of restores written one row at a time": {
    stored: "deleted",
    run: (store, id, value) =>
      store.nodes.Asset.bulkUpsertById([
        { id: `${id}-other`, props: last(id, value) },
        { id, props: leading(id, value) },
        { id, props: leading(id, value) },
      ]),
  },
};

async function holdClaim(
  holder: PoolClient,
  value: string,
  constraint: string,
): Promise<void> {
  const held = await holder.query(
    `SELECT 1 FROM typegraph_node_uniques
     WHERE key = $1 AND constraint_name = $2 FOR UPDATE`,
    [value, constraint],
  );
  expect(held.rowCount).toBe(1);
}

describe.runIf(process.env["POSTGRES_URL"])("claim acquisition order", () => {
  let writer: Pool;
  let observer: Pool;
  let nextValue = 0;

  beforeAll(async () => {
    writer = new Pool({
      connectionString: TEST_DATABASE_URL,
      max: 2,
      application_name: WRITER_APPLICATION,
    });
    observer = new Pool({ connectionString: TEST_DATABASE_URL, max: 2 });
    await runServerSuiteSetup(
      "claim-acquisition-order",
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
        throw new Error(
          "The write finished without waiting for the held claim",
        );
    }
    throw new Error("The write never waited for the held claim");
  }

  /** The constraints whose claim rows of `value` no transaction has locked. */
  async function freeClaims(value: string): Promise<readonly string[]> {
    const { rows } = await observer.query<{ name: string }>(
      `SELECT constraint_name AS name FROM typegraph_node_uniques
       WHERE key = $1 FOR UPDATE SKIP LOCKED`,
      [value],
    );
    return rows.map(({ name }) => name).toSorted();
  }

  describe.each([false, true])("with history: %s", (history) => {
    it.each(["live", "deleted"])(
      "locks the %s rows of a set that repeats an id in id order",
      async (stored) => {
        const [store] = await openStore(writer, history);
        nextValue += 1;
        const [low, high] = ["a", "b"].map(
          (suffix) => `row-${String(nextValue)}-${suffix}`,
        ) as [string, string];
        for (const id of [low, high]) {
          await store.nodes.Asset.create(propsOf(id), { id });
          if (stored === "deleted")
            await store.nodes.Asset.delete(asNodeId(id));
        }
        const holder = await observer.connect();
        try {
          await holder.query("BEGIN");
          const held = await holder.query(
            "SELECT 1 FROM typegraph_nodes WHERE id = $1 FOR UPDATE",
            [low],
          );
          expect(held.rowCount).toBe(1);
          const written = store.nodes.Asset.bulkUpsertById(
            [high, low, high].map((id, index) => ({
              id,
              props: propsOf(`${id}-${String(index)}`),
            })),
          );
          await waitUntilWriterWaits(written);

          const free = await observer.query(
            "SELECT 1 FROM typegraph_nodes WHERE id = $1 FOR UPDATE SKIP LOCKED",
            [high],
          );
          await holder.query("COMMIT");
          await written;

          expect(free.rowCount).toBe(1);
        } finally {
          // Ends the transaction when an assertion or a write failed inside it.
          await holder.query("ROLLBACK");
          holder.release();
        }
      },
    );

    it.each(Object.entries(WRITES))("%s", async (_, { stored, run }) => {
      const [store] = await openStore(writer, history);
      for (const [index, constraint] of ACQUISITION_ORDER.entries()) {
        nextValue += 1;
        const value = `value-${String(nextValue)}`;
        const id = `node-${String(nextValue)}`;
        // A deleted node leaves the claim rows of `value`, which anyone may
        // take over.
        await store.nodes.Asset.create(propsOf(value), { id: `${id}-first` });
        await store.nodes.Asset.delete(asNodeId(`${id}-first`));
        if (stored !== "none") {
          for (const stem of [id, `${id}-other`]) {
            const before = { id: stem, props: propsOf(`${stem}-before`) };
            await store.nodes.Asset.create(before.props, { id: stem });
            if (stored === "deleted")
              await store.nodes.Asset.delete(asNodeId(stem));
          }
        }
        const holder = await observer.connect();
        try {
          await holder.query("BEGIN");
          await holdClaim(holder, value, constraint);
          const written = run(store, id, value);
          await waitUntilWriterWaits(written);

          const free = await freeClaims(value);
          await holder.query("COMMIT");
          await written;

          expect(free).toEqual(
            expect.arrayContaining(ACQUISITION_ORDER.slice(index + 1)),
          );
        } finally {
          // Ends the transaction when an assertion or a write failed inside it.
          await holder.query("ROLLBACK");
          holder.release();
        }
      }
    });
  });
});
