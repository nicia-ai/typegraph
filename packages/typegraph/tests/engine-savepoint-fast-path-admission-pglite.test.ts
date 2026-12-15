/**
 * A Store opened over a backend bound to the caller's PostgreSQL transaction
 * runs `store.transaction` inside an engine savepoint. When a statement in
 * that savepoint fails with a SQLSTATE, the savepoint is aborted and its
 * recovery records the failure. A sibling call admitted before that failure
 * must have its next member refused with `TransactionDoomedError` before any
 * statement reaches the driver, exactly as `admitMember` decides, on every
 * gate path including the fast ones.
 */
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  createStore,
  createStoreWithSchema,
  defineGraph,
  defineNode,
} from "../src";
import { createPostgresBackend } from "../src/backend/drizzle/postgres";
import { TransactionDoomedError } from "../src/errors";

const Item = defineNode("Item", { schema: z.object({ name: z.string() }) });
const graph = defineGraph({
  id: "engine_savepoint_fast_path",
  nodes: { Item: { type: Item } },
  edges: {},
});

describe("engine savepoint recovery failure (PGlite)", () => {
  it("refuses a sibling's next member after a SQLSTATE failure inside an engine savepoint", async () => {
    const client = await PGlite.create();
    try {
      const db = drizzle(client);
      await createStoreWithSchema(graph, createPostgresBackend(db));
      await client.exec(`
        CREATE FUNCTION fail_bad_item() RETURNS trigger AS $$
        BEGIN
          IF NEW.id = 'bad' THEN RAISE EXCEPTION 'bad item refused'; END IF;
          RETURN NEW;
        END $$ LANGUAGE plpgsql;
        CREATE TRIGGER fail_bad_item BEFORE INSERT ON typegraph_nodes
          FOR EACH ROW EXECUTE FUNCTION fail_bad_item();
      `);
      let failure: unknown;
      let siblingOutcome: unknown;
      await db
        .transaction(async (outer) => {
          const store = createStore(
            graph,
            createPostgresBackend(outer, {
              capabilities: { maxBindParameters: 16 },
            }),
          );
          await store.transaction(async (tx) => {
            const sibling = tx.nodes.Item.bulkCreate(
              Array.from({ length: 40 }, (_, index) => ({
                id: `good-${String(index)}`,
                props: { name: "good" },
              })),
            ).then(
              () => "resolved" as const,
              (error: unknown) => error,
            );
            try {
              await tx.nodes.Item.create({ name: "bad" }, { id: "bad" });
            } catch (error) {
              failure = error;
            }
            siblingOutcome = await sibling;
          });
        })
        .catch(() => {
          // The savepoint's doom surfaces here; only the sibling's in-callback
          // outcome is under test.
        });
      expect(failure).toBeInstanceOf(Error);
      expect(siblingOutcome).toBeInstanceOf(TransactionDoomedError);
    } finally {
      await client.close();
    }
  });
});
