import { setImmediate } from "node:timers/promises";

import {
  createPostgresBackend,
  generatePostgresMigrationSQL,
} from "@nicia-ai/typegraph/adapters/drizzle/postgres";
import { drizzle } from "drizzle-orm/node-postgres";
import { Client, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import {
  createStore,
  createStoreWithSchema,
  defineGraph,
  defineNode,
  TypeGraphError,
} from "../src";
import { createGate } from "./concurrency-utils";
import { provisionPostgresTestDatabase } from "./postgres-test-database";

const Note = defineNode("Note", { schema: z.object({ body: z.string() }) });
const graph = defineGraph({
  id: "caller_owned_transaction_observation",
  nodes: { Note: { type: Note } },
  edges: {},
});

const DATABASE_URL = await provisionPostgresTestDatabase(import.meta.url);

describe.runIf(process.env["POSTGRES_URL"])(
  "caller-owned transaction observation",
  () => {
    let client: Client;
    let store: Awaited<
      ReturnType<typeof createStoreWithSchema<typeof graph>>
    >[0];

    beforeAll(async () => {
      client = new Client({ connectionString: DATABASE_URL });
      await client.connect();
      await client.query(generatePostgresMigrationSQL());
      const backend = createPostgresBackend(drizzle(client));
      [store] = await createStoreWithSchema(graph, backend);
    });

    afterAll(async () => {
      await client.end();
    });

    it("keeps independent reads outside a rolled-back transaction across two wrappers", async () => {
      const other = createStore(graph, createPostgresBackend(drizzle(client)));
      const entered = createGate();
      const release = createGate();
      const holder = store.transaction(async (tx) => {
        await tx.nodes.Note.create({ body: "private" });
        entered.open();
        await release.opened;
        throw new Error("abort holder");
      });
      await Promise.race([entered.opened, holder]);
      const sends = vi.spyOn(client, "query");
      const read = other.nodes.Note.count();
      try {
        await setImmediate();
        expect(sends).not.toHaveBeenCalled();
      } finally {
        sends.mockRestore();
        release.open();
        await expect(holder).rejects.toThrow("abort holder");
      }
      expect(await read).toBe(0);
    });

    it.each([1, 2])("uses the actual pool capacity (max %i)", async (max) => {
      const pool = new Pool({
        connectionString: DATABASE_URL,
        max,
        connectionTimeoutMillis: 3000,
      });
      try {
        const first = createStore(graph, createPostgresBackend(drizzle(pool)));
        const other = createStore(graph, createPostgresBackend(drizzle(pool)));
        await expect(
          first.transaction(async (tx) => {
            await tx.nodes.Note.create(
              { body: "private" },
              { id: "transient" },
            );
            const outcome = await other.nodes.Note.count().catch(
              (error: unknown) => error,
            );
            expect({ outcome }).toMatchObject({
              outcome:
                max === 1 ?
                  { details: { code: "SERIALIZED_QUEUE_REENTRANT_SUBMISSION" } }
                : 0,
            });
            expect(pool.totalCount).toBe(max);
            expect(await tx.nodes.Note.count()).toBe(1);
            throw new Error("end probe");
          }),
        ).rejects.toThrow("end probe");
        expect(await first.nodes.Note.count()).toBe(0);
      } finally {
        await pool.end();
      }
    });

    it("a root write cannot commit the caller's open transaction", async () => {
      await client.query("BEGIN");
      let refusal: unknown;
      try {
        await store.nodes.Note.create({ body: "uncommitted" });
      } catch (error) {
        refusal = error;
      } finally {
        await client.query("ROLLBACK");
      }
      expect(refusal).toBeInstanceOf(TypeGraphError);
      expect(await store.nodes.Note.count()).toBe(0);
    });
  },
);
