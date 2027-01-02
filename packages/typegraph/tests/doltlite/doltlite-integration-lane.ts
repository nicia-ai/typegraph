/**
 * The DoltLite lane of the shared integration suite. Vectors are off, as on
 * the raw SQLite lane; `vector.test.ts` covers them.
 */
import type Database from "better-sqlite3";
import type { BetterSQLite3Database } from "drizzle-orm/better-sqlite3";

import { createDoltliteBackend } from "../../src/backend/doltlite";
import {
  type DoltliteDatabase,
  openDoltliteDatabase,
} from "../../src/backend/drizzle/doltlite-connection";
import { createSqliteTables } from "../../src/backend/drizzle/schema/sqlite";
import { createSqliteBackend } from "../../src/backend/sqlite";
import { refuseUnsupportedSerializedBackendCapabilities } from "../backends/integration/test-context";
import type { IntegrationSuiteSlice } from "../backends/integration-registrations";
import { createIntegrationTestSuite } from "../backends/integration-test-suite";
import { openReopenableDoltliteStorage } from "../helpers/reopenable-storage";
import { openTracedSqliteConnection } from "../helpers/traced-connection";

const LANE_NAME = "DoltLite (experimental)";

/** DoltLite runs on Drizzle's better-sqlite3 session, under its own class. */
function asBetterSqlite3Database(db: DoltliteDatabase): BetterSQLite3Database {
  return db;
}

export function registerDoltliteIntegrationLane(
  params: Readonly<{ slice: IntegrationSuiteSlice }>,
): void {
  createIntegrationTestSuite(
    LANE_NAME,
    async () => {
      const { backend, db } = await createDoltliteBackend({ vector: false });
      return {
        backend,
        sqliteDatabase: asBetterSqlite3Database(db),
        cleanup: () => backend.close(),
        createSerializedBackend: async (overrides) => {
          refuseUnsupportedSerializedBackendCapabilities(LANE_NAME, overrides);
          const serializedOptions = {
            schemaProvisioning: overrides?.schemaProvisioning ?? "dml-only",
            ...(overrides?.tableNames === undefined ?
              {}
            : { tables: createSqliteTables(overrides.tableNames) }),
          } as const;
          const serialized = await createDoltliteBackend({
            ...serializedOptions,
            vector: false,
          });
          return {
            backend: serialized.backend,
            createWrapper: () =>
              Promise.resolve(
                createSqliteBackend(serialized.db, {
                  ...serializedOptions,
                  executionProfile: { isSync: true },
                }),
              ),
            createWrapperOfLoadedCopy: async () => {
              const loaded = await import("../../src/backend/sqlite");
              return loaded.createSqliteBackend(serialized.db, {
                ...serializedOptions,
                executionProfile: { isSync: true },
              });
            },
            close: () => serialized.backend.close(),
          };
        },
      };
    },
    {
      slice: params.slice,
      // The lane keeps every expectation of the better-sqlite3 one, statement
      // goldens included: both run the same Drizzle session.
      driver: "better-sqlite3",
      openTracedConnection: (tableNameSets) =>
        openTracedSqliteConnection(tableNameSets, () => {
          const { connection, db } = openDoltliteDatabase(":memory:", {
            readOnly: false,
          });
          return {
            client: connection as unknown as Database.Database,
            db: asBetterSqlite3Database(db),
          };
        }),
      openReopenableStorage: openReopenableDoltliteStorage,
    },
  );
}
