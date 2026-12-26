/**
 * The postgres-js lane of the shared integration suite.
 *
 * Mirrors `postgres-integration-lane.ts` but wires the backend through
 * `drizzle-orm/postgres-js` + the `postgres` driver, so the full integration
 * suite proves driver-agnostic behavior end-to-end.
 *
 * Shared by this lane's `postgres-js-integration-slice-*.test.ts` files. Each
 * slice file provisions its OWN database and passes its URL in — the database
 * is named after the calling test file, so the URL cannot be resolved here.
 * Registered only when `POSTGRES_URL` is set (`scripts/test-postgres.sh`).
 */
import { drizzle } from "drizzle-orm/postgres-js";
import postgres, { type Sql } from "postgres";
import { afterAll, beforeAll, beforeEach, describe } from "vitest";

import { createPostgresTables } from "../../../src/backend/drizzle/schema/postgres";
import { createPostgresBackend } from "../../../src/backend/postgres";
import { requireDefined } from "../../../src/utils/presence";
import { createPgliteFixturePool } from "../../graph-merge/pglite-fixture-pool";
import { openReopenablePostgresJsStorage } from "../../helpers/reopenable-storage";
import { openTracedPostgresJsConnection } from "../../helpers/traced-connection";
import type { IntegrationSuiteSlice } from "../integration-registrations";
import { createIntegrationTestSuite } from "../integration-test-suite";
import {
  clearPostgresJsLaneData,
  connectPostgresJsLaneClient,
  migratePostgresJsLaneTables,
  POSTGRES_JS_LANE_MAX_CONNECTIONS,
} from "./postgres-js-lane-database";

export function registerPostgresJsIntegrationLane(
  params: Readonly<{ databaseUrl: string; slice: IntegrationSuiteSlice }>,
): void {
  const { databaseUrl, slice } = params;

  describe.runIf(process.env["POSTGRES_URL"])(
    "PostgreSQL (postgres-js driver) Integration Test Suite",
    () => {
      const isolatedPool = createPgliteFixturePool();
      let sharedSql: Sql | undefined;

      beforeAll(async () => {
        sharedSql = requireDefined(
          await connectPostgresJsLaneClient(databaseUrl),
          "POSTGRES_URL is set but the postgres-js integration lane could not connect.",
        );
        await migratePostgresJsLaneTables(sharedSql);
      });

      afterAll(async () => {
        await Promise.all([sharedSql?.end(), isolatedPool.dispose()]);
      });

      beforeEach(async () => {
        await clearPostgresJsLaneData(requireDefined(sharedSql));
      });

      createIntegrationTestSuite(
        "PostgreSQL (postgres-js)",
        () => {
          const sql = postgres(databaseUrl, {
            max: POSTGRES_JS_LANE_MAX_CONNECTIONS,
          });
          return {
            backend: createPostgresBackend(drizzle(sql)),
            cleanup: async () => {
              await sql.end();
            },
            // The suite's own client runs at `max: 4` and is audited
            // `independent`; `{ max: 1 }` is its serialized shape.
            // `overrides.capabilities` is forwarded into
            // `createPostgresBackend` itself — applied at construction, before
            // this connection's write-fence target and derived `unitOfWork`
            // are resolved — for a test that needs a real second connection
            // declaring a non-default write fence.
            createSerializedBackend: (overrides) => {
              const serializedSql = postgres(databaseUrl, { max: 1 });
              const serializedOptions = {
                ...(overrides?.capabilities === undefined ?
                  {}
                : { capabilities: overrides.capabilities }),
                schemaProvisioning: overrides?.schemaProvisioning ?? "dml-only",
                ...(overrides?.tableNames === undefined ?
                  {}
                : { tables: createPostgresTables(overrides.tableNames) }),
              } as const;
              return Promise.resolve({
                backend: createPostgresBackend(
                  drizzle(serializedSql),
                  serializedOptions,
                ),
                // The factory again over the same one-connection client: a
                // second wrapper, not a derivation of `backend`.
                createWrapper: () =>
                  Promise.resolve(
                    createPostgresBackend(
                      drizzle(serializedSql),
                      serializedOptions,
                    ),
                  ),
                // The same, through the factory module the registry resolves
                // now.
                createWrapperOfLoadedCopy: async () => {
                  const loaded = await import("../../../src/backend/postgres");
                  return loaded.createPostgresBackend(
                    drizzle(serializedSql),
                    serializedOptions,
                  );
                },
                close: () => serializedSql.end(),
              });
            },
          };
        },
        {
          slice,
          driver: "postgres-js",
          openTracedConnection: (tableNameSets) =>
            openTracedPostgresJsConnection(databaseUrl, tableNameSets),
          openReopenableStorage: () =>
            openReopenablePostgresJsStorage(databaseUrl),
          // Only isolated scratch databases use PGlite. As in the PGlite lane,
          // each live fixture has its own engine and a fresh schema.
          createIsolatedBackend: () => isolatedPool.makeFixture(),
          // A real `postgres-js` client against a real, provisioned
          // PostgreSQL server: two `createSerializedBackend()` handles are
          // genuinely independent physical connections.
          serverLaneConcurrency: true,
        },
      );
    },
  );
}
