/**
 * Real-PostgreSQL two-connection race on a supplied edge ID under READ COMMITTED.
 *
 * The holder transaction inserts an edge with a caller-supplied ID and parks
 * before committing. The contender transaction writes a side node and then
 * creates an edge with the same supplied ID: its existence probe observes no
 * committed row, so its INSERT blocks on the holder's primary-key lock. Once
 * the holder commits, the contender's INSERT receives SQLSTATE 23505, which
 * must doom the contender's transaction with a typed TransactionDoomedError
 * for every subsequent statement and at commit, ensuring its side node does
 * not commit.
 *
 * Skipped automatically when `POSTGRES_URL` is unset.
 */
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";

import {
  createStoreWithSchema,
  defineEdge,
  defineGraph,
  defineNode,
} from "../../../src";
import { generatePostgresMigrationSQL } from "../../../src/backend/drizzle/ddl";
import { createPostgresBackend } from "../../../src/backend/postgres";
import { provisionPostgresTestDatabase } from "../../postgres-test-database";
import {
  poolApplicationName,
  raceAgainstHeldTransaction,
  requireError,
} from "./held-transaction-race";
import { runServerSuiteSetup } from "./server-suite-setup";

const TEST_DATABASE_URL = await provisionPostgresTestDatabase(import.meta.url);

const HOLDER_APP = "tg_supplied_edge_id_race_holder";
const CONTENDER_APP = "tg_supplied_edge_id_race_contender";

const Item = defineNode("Item", {
  schema: z.object({ label: z.string() }),
});

const link = defineEdge("link", {
  schema: z.object({ label: z.string() }),
});

const graph = defineGraph({
  id: "concurrent_supplied_edge_id_race",
  nodes: { Item: { type: Item } },
  edges: { link: { type: link, from: [Item], to: [Item] } },
});

describe.runIf(process.env["POSTGRES_URL"])(
  "concurrent supplied edge id race on PostgreSQL",
  () => {
    let holderPool: Pool | undefined;
    let contenderPool: Pool | undefined;
    let probePool: Pool | undefined;

    beforeAll(async () => {
      const nextHolderPool = new Pool({
        connectionString: TEST_DATABASE_URL,
        max: 2,
        ...poolApplicationName(HOLDER_APP),
      });
      const nextContenderPool = new Pool({
        connectionString: TEST_DATABASE_URL,
        max: 2,
        ...poolApplicationName(CONTENDER_APP),
      });
      const nextProbePool = new Pool({
        connectionString: TEST_DATABASE_URL,
        max: 2,
      });
      await runServerSuiteSetup(
        "concurrent-supplied-edge-id-race",
        [nextHolderPool, nextContenderPool, nextProbePool],
        async () => {
          await nextHolderPool.query(generatePostgresMigrationSQL());
        },
      );
      holderPool = nextHolderPool;
      contenderPool = nextContenderPool;
      probePool = nextProbePool;
    });

    afterAll(async () => {
      await Promise.all(
        [holderPool, contenderPool, probePool]
          .filter((pool): pool is Pool => pool !== undefined)
          .map((pool) => pool.end()),
      );
    });

    it("dooms the losing transaction with a typed refusal and commits none of its writes", async () => {
      if (
        holderPool === undefined ||
        contenderPool === undefined ||
        probePool === undefined
      ) {
        throw new Error("PostgreSQL pools were not initialized");
      }
      const [holderStore] = await createStoreWithSchema(
        graph,
        createPostgresBackend(drizzle(holderPool)),
      );
      const [contenderStore] = await createStoreWithSchema(
        graph,
        createPostgresBackend(drizzle(contenderPool)),
      );

      const nodeA = await holderStore.nodes.Item.create(
        { label: "a" },
        { id: "a" },
      );
      const nodeB = await holderStore.nodes.Item.create(
        { label: "b" },
        { id: "b" },
      );

      let callError: unknown;
      let laterError: unknown;

      const race = await raceAgainstHeldTransaction({
        probe: probePool,
        holderApplication: HOLDER_APP,
        contenderApplication: CONTENDER_APP,
        holder: async (holdOpen) => {
          await holderStore.transaction(async (tx) => {
            await tx.edges.link.create(
              nodeA,
              nodeB,
              { label: "winner" },
              { id: "e1" },
            );
            await holdOpen();
          });
        },
        contender: async () => {
          await contenderStore.transaction(async (tx) => {
            await tx.nodes.Item.create({ label: "loser-side" }, { id: "side" });
            try {
              await tx.edges.link.create(
                nodeA,
                nodeB,
                { label: "loser" },
                { id: "e1" },
              );
            } catch (error) {
              callError = error;
            }
            try {
              laterError = await tx.nodes.Item.count();
            } catch (error) {
              laterError = error;
            }
          });
        },
      });

      const foundItems = await holderStore.nodes.Item.find();
      const items = foundItems
        .map((row) => row.id)
        .toSorted((left, right) => left.localeCompare(right));

      expect(race.contenderState).toBe("blocked");
      expect(race.holder.status).toBe("ok");
      expect(callError).toBeDefined();
      expect(laterError).toMatchObject({ code: "TRANSACTION_DOOMED" });
      expect(requireError(race.contender)).toMatchObject({
        code: "TRANSACTION_DOOMED",
      });
      expect(items).toEqual(["a", "b"]);
    });
  },
);
