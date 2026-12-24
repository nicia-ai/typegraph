/**
 * TypeGraph names its statements so PostgreSQL can keep one plan per text.
 * PostgreSQL keeps planning each execution afresh instead while the plan for
 * the actual values looks cheaper than the one that fits any value, so a
 * statement whose row estimates depend on its parameters pays its planning
 * time on every call. This asks the server which of the two it is doing.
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
import { createPostgresBackend } from "../../../src/backend/drizzle/postgres";
import { requireDefined } from "../../../src/utils/presence";
import { provisionPostgresTestDatabase } from "../../postgres-test-database";

const TEST_DATABASE_URL = await provisionPostgresTestDatabase(import.meta.url);

/** PostgreSQL plans the first five executions for their values regardless. */
const VALUE_PLANNED_EXECUTIONS = 5;
const EXECUTIONS = 12;

const Person = defineNode("Person", { schema: z.object({ name: z.string() }) });
const knows = defineEdge("knows", { schema: z.object({}) });
const graph = defineGraph({
  id: "prepared_plan_stability",
  nodes: { Person: { type: Person } },
  edges: { knows: { type: knows, from: [Person], to: [Person] } },
});

type PlanCounts = Readonly<{
  statement: string;
  generic: number;
  custom: number;
}>;

describe.runIf(process.env["POSTGRES_URL"])("prepared plan stability", () => {
  let pool: Pool;

  beforeAll(() => {
    // Two connections, because a pool capped at one takes the separate
    // statements instead of the fused batch.
    pool = new Pool({ connectionString: TEST_DATABASE_URL, max: 2 });
  });

  afterAll(async () => {
    await pool.end();
  });

  it.each([1, 2, 4, 8])(
    "settles on one plan for a batch of %i edges",
    async (batchSize) => {
      const backend = createPostgresBackend(drizzle(pool), { vector: false });
      await backend.bootstrapTables?.();
      const [store] = await createStoreWithSchema(graph, backend);
      const people = await store.nodes.Person.bulkCreate(
        Array.from({ length: batchSize * 2 }, (_, index) => ({
          props: { name: `person-${index}` },
        })),
      );
      for (let execution = 0; execution < EXECUTIONS; execution += 1) {
        await store.edges.knows.bulkCreate(
          Array.from({ length: batchSize }, (_, index) => ({
            from: requireDefined(people[index * 2]),
            to: requireDefined(people[index * 2 + 1]),
            props: {},
          })),
        );
      }

      // Statements belong to the connection that prepared them, and which of
      // the pool's two that was is the pool's business.
      const clients = [await pool.connect(), await pool.connect()];
      const results = await Promise.all(
        clients.map((client) =>
          client.query<PlanCounts>(
            `SELECT statement, generic_plans::int AS generic, custom_plans::int AS custom
             FROM pg_prepared_statements
             WHERE statement LIKE '%"locked_endpoints"%'`,
          ),
        ),
      );
      for (const client of clients) client.release();
      const rows = results
        .flatMap((result) => result.rows)
        .filter((row) =>
          new RegExp(String.raw`LIMIT ${batchSize * 2}\s`).test(row.statement),
        );
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        custom: VALUE_PLANNED_EXECUTIONS,
        generic: EXECUTIONS - VALUE_PLANNED_EXECUTIONS,
      });
    },
  );
});
