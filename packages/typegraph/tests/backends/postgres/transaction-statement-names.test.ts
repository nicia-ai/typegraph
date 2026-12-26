/**
 * Statements of a transaction are named prepared statements on node-postgres,
 * exactly as statements outside one are. PostgreSQL otherwise parses and plans
 * each of them again on every write, and a history write does that while it
 * holds its graph's lock.
 *
 * Skipped automatically when `POSTGRES_URL` is unset.
 */
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool, type PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";

import { createStoreWithSchema, defineGraph, defineNode } from "../../../src";
import { generatePostgresMigrationSQL } from "../../../src/backend/drizzle/ddl";
import { createPostgresBackend } from "../../../src/backend/postgres";
import { provisionPostgresTestDatabase } from "../../postgres-test-database";

const POSTGRES_AVAILABLE = process.env["POSTGRES_URL"] !== undefined;
const TEST_DATABASE_URL = await provisionPostgresTestDatabase(import.meta.url);

const Person = defineNode("Person", {
  schema: z.object({ name: z.string() }),
});

const graph = defineGraph({
  id: "transaction-statement-names",
  nodes: { Person: { type: Person } },
  edges: {},
});

type SentStatement = Readonly<{
  name: string | undefined;
  text: string;
  parameters: number;
}>;

describe.skipIf(!POSTGRES_AVAILABLE)(
  "prepared statement names inside transactions",
  () => {
    const sent: SentStatement[] = [];
    let pool: Pool;

    beforeAll(async () => {
      pool = new Pool({ connectionString: TEST_DATABASE_URL, max: 1 });
      await pool.query(generatePostgresMigrationSQL());
      pool.on("acquire", (client) => {
        recordStatements(client);
      });
    });

    afterAll(async () => {
      await pool.end();
    });

    const recorded = new WeakSet<PoolClient>();

    function recordStatements(client: PoolClient): void {
      if (recorded.has(client)) return;
      recorded.add(client);
      const query = client.query.bind(client) as (
        ...queryArguments: unknown[]
      ) => unknown;
      Object.assign(client, {
        query: (...queryArguments: unknown[]) => {
          const [first, second] = queryArguments;
          const config = (
            typeof first === "string" ?
              { text: first }
            : first) as Readonly<{
            name?: string;
            text: string;
            values?: readonly unknown[];
          }>;
          const values = config.values ?? (Array.isArray(second) ? second : []);
          sent.push({
            name: config.name,
            text: config.text,
            parameters: values.length,
          });
          return query(...queryArguments);
        },
      });
    }

    async function preparedStatementCount(): Promise<number> {
      const result = await pool.query<{ count: number }>(
        "SELECT count(*)::int AS count FROM pg_prepared_statements",
      );
      return result.rows[0]?.count ?? 0;
    }

    async function openStore(prepareStatements: boolean) {
      const [store] = await createStoreWithSchema(
        graph,
        createPostgresBackend(drizzle(pool), { prepareStatements }),
        { history: true },
      );
      return store;
    }

    type OpenStore = Awaited<ReturnType<typeof openStore>>;

    async function writeOnce(store: OpenStore, name: string): Promise<void> {
      const person = await store.nodes.Person.create({ name });
      await store.nodes.Person.update(person.id, { name: `${name} again` });
      await store.nodes.Person.delete(person.id);
      await store.transaction(async (tx) => {
        await tx.nodes.Person.create({ name: `${name} in a transaction` });
      });
    }

    it("names what binds parameters, and reuses the names on later writes", async () => {
      const store = await openStore(true);
      await writeOnce(store, "warm");
      const preparedAfterOne = await preparedStatementCount();

      sent.length = 0;
      for (const name of ["Ada", "Grace", "Edsger"]) {
        await writeOnce(store, name);
      }

      expect(sent.some(({ text }) => /^begin/i.test(text))).toBe(true);
      expect(
        sent.filter(
          ({ name, parameters }) => parameters > 0 && name === undefined,
        ),
      ).toEqual([]);
      expect(
        sent.filter(
          ({ name, parameters }) => parameters === 0 && name !== undefined,
        ),
      ).toEqual([]);
      expect(await preparedStatementCount()).toBe(preparedAfterOne);
    });

    it("names nothing when prepareStatements is false", async () => {
      const store = await openStore(false);
      sent.length = 0;
      await writeOnce(store, "unprepared");

      expect(sent.some(({ parameters }) => parameters > 0)).toBe(true);
      expect(sent.filter(({ name }) => name !== undefined)).toEqual([]);
    });
  },
);
