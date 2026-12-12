import {
  createPostgresBackend,
  generatePostgresMigrationSQL,
} from "@nicia-ai/typegraph/adapters/drizzle/postgres";
import { drizzle } from "drizzle-orm/node-postgres";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";

import {
  createStoreWithSchema,
  defineGraph,
  defineNode,
  TypeGraphError,
} from "../src";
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
      expect(refusal === undefined || refusal instanceof TypeGraphError).toBe(
        true,
      );
      expect(await store.nodes.Note.count()).toBe(0);
    });
  },
);
