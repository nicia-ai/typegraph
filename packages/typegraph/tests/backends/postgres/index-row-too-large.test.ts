import { drizzle as drizzleNodePostgres } from "drizzle-orm/node-postgres";
import { drizzle as drizzlePostgresJs } from "drizzle-orm/postgres-js";
import { Pool } from "pg";
import { afterAll, beforeAll, describe } from "vitest";

import { generatePostgresMigrationSQL } from "../../../src/backend/drizzle/ddl";
import { createPostgresBackend } from "../../../src/backend/postgres";
import { requireDefined } from "../../../src/utils/presence";
import { provisionPostgresTestDatabase } from "../../postgres-test-database";
import { registerIndexRowTooLargeSuite } from "./index-row-too-large-suite";
import {
  DROP_DECLARED_INDEXES_SQL,
  TRUNCATE_RESETTABLE_TABLES_SQL,
} from "./managed-tables";
import { POSTGRES_JS_VERSIONS } from "./postgres-js-versions";

const connectionString = await provisionPostgresTestDatabase(import.meta.url);

describe.skipIf(process.env["POSTGRES_URL"] === undefined)(
  "PostgreSQL server",
  () => {
    let pool: Pool;
    const clients = POSTGRES_JS_VERSIONS.map(({ name, connect }) => ({
      name,
      open: () =>
        connect(requireDefined(connectionString), {
          max: 4,
          onnotice: () => {
            // IF NOT EXISTS notices are expected.
          },
        }),
    }));

    async function reset(): Promise<void> {
      await pool.query(DROP_DECLARED_INDEXES_SQL);
      await pool.query(TRUNCATE_RESETTABLE_TABLES_SQL);
    }

    beforeAll(async () => {
      pool = new Pool({ connectionString });
      await pool.query(generatePostgresMigrationSQL());
    });

    afterAll(async () => {
      await pool.end();
    });

    registerIndexRowTooLargeSuite(
      "node-postgres",
      async () => {
        await reset();
        return {
          backend: createPostgresBackend(drizzleNodePostgres(pool)),
          runSql: (statement) => pool.query(statement),
        };
      },
      true,
    );

    for (const { name, open } of clients) {
      describe(`${name} client`, () => {
        let client: ReturnType<typeof open>;

        beforeAll(() => {
          client = open();
        });

        afterAll(async () => {
          await client.end();
        });

        registerIndexRowTooLargeSuite(
          name,
          async () => {
            await reset();
            return {
              backend: createPostgresBackend(drizzlePostgresJs(client)),
              runSql: (statement) => pool.query(statement),
            };
          },
          true,
        );
      });
    }
  },
);
