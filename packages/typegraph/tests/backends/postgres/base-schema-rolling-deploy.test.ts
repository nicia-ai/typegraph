/**
 * A worker that keeps its connection while another process migrates.
 *
 * TypeGraph sends named prepared statements, and many read whole rows with
 * `SELECT *` or `RETURNING *`. PostgreSQL plans such a statement again after a
 * new index or table, but refuses it once its columns changed: "cached plan
 * must not change result type" (0A000). So a minor base-schema version adds
 * tables and indexes only, and a new column needs a major one. The SQLite and
 * PGlite cases in `base-schema-previous-release.test.ts` reopen the database,
 * and cannot see this.
 *
 * The last case fails once no prepared statement reads a wildcard; a nullable
 * column can then be a minor change.
 *
 * Skipped automatically when `POSTGRES_URL` is unset.
 */
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import * as core from "../../../src";
import { CURRENT_BASE_SCHEMA_VERSION } from "../../../src/backend/drizzle/base-schema";
import { generatePostgresMigrationSQL } from "../../../src/backend/drizzle/ddl";
import { createPostgresBackend } from "../../../src/backend/postgres";
import { createLocalPgliteBackend } from "../../../src/backend/postgres/pglite";
import { createLocalSqliteBackend } from "../../../src/backend/sqlite/local";
import { createVerifiedStore } from "../../../src/schema";
import {
  encodeBaseSchemaVersion,
  parseBaseSchemaVersion,
} from "../../../src/utils/base-schema-version";
import { requireDefined } from "../../../src/utils/presence";
import {
  additions,
  migrate,
  openWorker,
  useStore,
} from "../../oracles/base-schema/scenario";
import { provisionPostgresTestDatabase } from "../../postgres-test-database";

const TEST_DATABASE_URL = await provisionPostgresTestDatabase(import.meta.url);

const runtime = {
  core,
  createVerifiedStore,
  sqlite: createLocalSqliteBackend,
  pglite: createLocalPgliteBackend,
};

let pools: Readonly<{ worker: Pool; migration: Pool }> | undefined;

function requirePools(): NonNullable<typeof pools> {
  return requireDefined(pools, "PostgreSQL pools were not initialized");
}

/** SQLSTATEs of `error` and its causes. */
function engineCodes(error: unknown): readonly unknown[] {
  return error instanceof Error ?
      [(error as { code?: unknown }).code, ...engineCodes(error.cause)]
    : [];
}

beforeAll(async () => {
  if (!process.env["POSTGRES_URL"]) return;
  const migration = new Pool({ connectionString: TEST_DATABASE_URL });
  await migration.query(generatePostgresMigrationSQL());
  // One connection, kept: every statement it prepared stays prepared.
  const worker = new Pool({
    connectionString: TEST_DATABASE_URL,
    max: 1,
    idleTimeoutMillis: 0,
  });
  pools = { worker, migration };
});

afterAll(async () => {
  await pools?.worker.end();
  await pools?.migration.end();
});

describe.runIf(process.env["POSTGRES_URL"])(
  "a worker that is connected while another process migrates (PostgreSQL)",
  () => {
    it("keeps working after tables and indexes were added, and not after a column was", async () => {
      const { worker, migration } = requirePools();
      const session = async () => {
        const result = await worker.query<{ pid: number }>(
          "SELECT pg_backend_pid() AS pid",
        );
        return result.rows[0]?.pid;
      };
      const backend = createPostgresBackend(drizzle(worker), { vector: false });
      const privileged = await migrate(
        runtime,
        createPostgresBackend(drizzle(migration), { vector: false }),
      );
      await privileged.nodes.Person.create({ email: "first", name: "first" });
      const store = await openWorker(runtime, backend);
      await useStore(store, "before");
      const connected = await session();

      const tables = await migration.query<{ name: string }>(
        "SELECT tablename AS name FROM pg_tables WHERE schemaname = 'public' AND tablename LIKE 'typegraph%'",
      );
      const { major, minor } = parseBaseSchemaVersion(
        CURRENT_BASE_SCHEMA_VERSION,
      );
      for (const statement of [
        ...additions(tables.rows.map(({ name }) => name)),
        `UPDATE typegraph_base_schema_versions SET version = ${String(encodeBaseSchemaVersion({ major, minor: minor + 1 }))}`,
      ])
        await migration.query(statement);

      expect(await useStore(store, "after")).toContain("after-created=after");
      // A worker of this release that starts now opens the database too.
      await useStore(await openWorker(runtime, backend), "restarted");
      expect(await session()).toBe(connected);

      await migration.query(
        "ALTER TABLE typegraph_nodes ADD COLUMN added_nullable TEXT",
      );
      const failure: unknown = await useStore(store, "column").catch(
        (error: unknown) => error,
      );
      expect(engineCodes(failure)).toContain("0A000");
    }, 60_000);
  },
);
