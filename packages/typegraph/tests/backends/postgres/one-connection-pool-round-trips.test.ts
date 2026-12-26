/**
 * What a managed write sends over a pool: one statement needs no transaction
 * around it, and a pool capped at one connection takes the same programs as a
 * larger one, since a transaction over it holds the connection exclusively.
 */
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool, type PoolClient } from "pg";
import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  createStoreWithSchema,
  defineEdge,
  defineGraph,
  defineNode,
} from "../../../src";
import { createPostgresBackend } from "../../../src/backend/drizzle/postgres";
import { requireDefined } from "../../../src/utils/presence";
import { provisionPostgresTestDatabase } from "../../postgres-test-database";

const TEST_DATABASE_URL = await provisionPostgresTestDatabase(import.meta.url);

const Person = defineNode("Person", { schema: z.object({ name: z.string() }) });
const knows = defineEdge("knows", { schema: z.object({ note: z.string() }) });
const graph = defineGraph({
  id: "one_connection_pool",
  nodes: { Person: { type: Person } },
  edges: { knows: { type: knows, from: [Person], to: [Person] } },
});

describe.runIf(process.env["POSTGRES_URL"])(
  "statements per managed write",
  () => {
    it.each([1, 4])("over a pool of %i", async (max) => {
      const pool = new Pool({ connectionString: TEST_DATABASE_URL, max });
      let sent = 0;
      pool.on("connect", (client: PoolClient) => {
        const query = client.query.bind(client) as (
          ...args: readonly unknown[]
        ) => unknown;
        client.query = ((...args: readonly unknown[]) => {
          sent += 1;
          return query(...args);
        }) as typeof client.query;
      });
      async function count(run: () => Promise<unknown>): Promise<number> {
        sent = 0;
        await run();
        return sent;
      }

      try {
        const backend = createPostgresBackend(drizzle(pool), { vector: false });
        await backend.bootstrapTables?.();
        const [store] = await createStoreWithSchema(graph, backend);
        const people = store.nodes.Person;
        const [from, to] = await people.bulkCreate([
          { props: { name: "a" } },
          { props: { name: "b" } },
        ]);
        const edge = await store.edges.knows.create(
          requireDefined(from),
          requireDefined(to),
          { note: "x" },
        );
        const loner = await people.create({ name: "c" });

        expect({
          create: await count(() => people.create({ name: "d" })),
          bulkCreate: await count(() =>
            people.bulkCreate([{ props: { name: "e" } }]),
          ),
          update: await count(() =>
            people.update(requireDefined(from).id, { name: "f" }),
          ),
          remove: await count(() => people.delete(loner.id)),
          edgeBulkCreate: await count(() =>
            store.edges.knows.bulkCreate([
              {
                from: requireDefined(from),
                to: requireDefined(to),
                props: { note: "y" },
              },
            ]),
          ),
          edgeUpdate: await count(() =>
            store.edges.knows.update(edge.id, { note: "z" }),
          ),
          edgeRemove: await count(() => store.edges.knows.delete(edge.id)),
        }).toEqual({
          create: 1,
          bulkCreate: 1,
          // A read, then the guarded write.
          update: 2,
          // A read, then BEGIN, the delete lock, the delete and COMMIT.
          remove: 5,
          edgeBulkCreate: 1,
          edgeUpdate: 2,
          edgeRemove: 2,
        });
      } finally {
        await pool.end();
      }
    });
  },
);
