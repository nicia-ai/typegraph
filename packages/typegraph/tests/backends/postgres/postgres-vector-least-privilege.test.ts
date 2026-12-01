/**
 * Regression test for the prod failure that drove the marker-based vector
 * gate: a least-privilege Postgres role (USAGE on schema `public`, full DML,
 * but NO `CREATE`) must be able to run every runtime vector op — because the
 * privileged migrator (`createStoreWithSchema`) provisions each per-`(kind,
 * field)` embedding table + durable marker up front, and the runtime hot path
 * only ASSERTS the marker (a SELECT) instead of issuing `CREATE TABLE`.
 *
 * Before the fix, `upsertEmbedding`/`vectorSearch` lazily ran
 * `CREATE TABLE IF NOT EXISTS` on the request connection, which a USAGE-only
 * role rejects with `permission denied for schema public` (SQLSTATE 42501) —
 * even when the table already exists, because Postgres runs the schema
 * aclcheck before the `IF NOT EXISTS` short-circuit.
 *
 * Skipped unless `POSTGRES_URL` is set (or `scripts/test-postgres.sh`).
 */
import { randomUUID } from "node:crypto";

import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "vitest";
import { z } from "zod";

import {
  createAdapterStoreWithSchema,
  createStore,
  createStoreWithSchema,
  defineGraph,
  defineNode,
  embedding,
  StoreNotInitializedError,
} from "../../../src";
import { generatePostgresMigrationSQL } from "../../../src/backend/drizzle/ddl";
import { pgvectorStrategy } from "../../../src/backend/postgres";
import { createPostgresBackend } from "../../../src/backend/postgres";
import { UnsupportedBackendCapabilityError } from "../../../src/errors-entry";
import { defineGraphExtension } from "../../../src/graph-extension";
import { sql as portableSql } from "../../../src/query/sql-fragment";
import { asCompiledRowsSql } from "../../../src/query/sql-intent";
import { createVerifiedStore } from "../../../src/schema";
import { requireDefined } from "../../../src/utils/presence";
import { errorChain } from "../../../src/utils/sql-errors";
import { provisionPostgresTestDatabase } from "../../postgres-test-database";

const TEST_DATABASE_URL = await provisionPostgresTestDatabase(import.meta.url);

const LEAST_PRIV_ROLE = `tg_vec_lp_runtime_${randomUUID().replaceAll("-", "")}`;
const LEAST_PRIV_ROLE_IDENTIFIER = `"${LEAST_PRIV_ROLE}"`;
const LEAST_PRIV_PASSWORD = "lp_runtime_pw";

const Document = defineNode("Doc", {
  schema: z.object({
    title: z.string(),
    embedding: embedding(4),
  }),
});

const VecGraph = defineGraph({
  // Distinct graph id so this file runs alongside the other postgres suites.
  id: "pg_vector_least_privilege",
  nodes: { Doc: { type: Document } },
  edges: {},
});

const PER_FIELD_TABLE = pgvectorStrategy.tableName(
  VecGraph.id,
  "Doc",
  "embedding",
);
const CONTRIB_MAT_TABLE = "typegraph_contribution_materializations";
const AdoptedVectorExtension = defineGraphExtension({
  nodes: {
    RuntimeAddedVector: {
      properties: {
        vector: {
          type: "array",
          items: { type: "number" },
          embedding: { dimensions: 3 },
          optional: true,
        },
      },
    },
  },
});

let ownerPool: Pool | undefined;
let leastPrivPool: Pool | undefined;
let leastPrivRoleCreated = false;
let publicCreateRevoked = false;

/** A Pool authenticating as the USAGE-only role against the same database. */
function leastPrivConnection(): Pool {
  const url = new URL(TEST_DATABASE_URL);
  return new Pool({
    host: url.hostname,
    port: url.port ? Number(url.port) : 5432,
    database: url.pathname.replace(/^\//, ""),
    user: LEAST_PRIV_ROLE,
    password: LEAST_PRIV_PASSWORD,
  });
}

beforeAll(async () => {
  if (!process.env["POSTGRES_URL"]) return;
  ownerPool = new Pool({ connectionString: TEST_DATABASE_URL });
  await ownerPool.query("SELECT 1");
  // Base typegraph_* tables for this suite's database.
  await ownerPool.query(generatePostgresMigrationSQL());

  // The role name is unique per test process because PostgreSQL roles are
  // cluster-global while grants and DROP OWNED are database-local. A fixed
  // name cannot be cleaned up safely when another database still grants it
  // privileges, and collides when worktrees run this suite concurrently.
  await ownerPool.query(
    `CREATE ROLE ${LEAST_PRIV_ROLE_IDENTIFIER} LOGIN PASSWORD '${LEAST_PRIV_PASSWORD}'`,
  );
  leastPrivRoleCreated = true;
  await ownerPool.query(
    `GRANT USAGE ON SCHEMA public TO ${LEAST_PRIV_ROLE_IDENTIFIER}`,
  );
  await ownerPool.query(
    `GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${LEAST_PRIV_ROLE_IDENTIFIER}`,
  );
  // DML on tables the owner creates later (the per-field vector table).
  await ownerPool.query(
    `ALTER DEFAULT PRIVILEGES IN SCHEMA public ` +
      `GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ${LEAST_PRIV_ROLE_IDENTIFIER}`,
  );
  // The crux: deny DDL. (Legacy databases grant CREATE to PUBLIC.)
  const publicSchemaPrivileges = await ownerPool.query<{
    public_has_create: boolean;
  }>(`
    SELECT EXISTS (
      SELECT 1
      FROM pg_namespace AS namespace
      CROSS JOIN LATERAL aclexplode(
        COALESCE(namespace.nspacl, acldefault('n', namespace.nspowner))
      ) AS privilege
      WHERE namespace.nspname = 'public'
        AND privilege.grantee = 0
        AND privilege.privilege_type = 'CREATE'
    ) AS public_has_create
  `);
  if (publicSchemaPrivileges.rows[0]?.public_has_create === true) {
    await ownerPool.query(`REVOKE CREATE ON SCHEMA public FROM PUBLIC`);
    publicCreateRevoked = true;
  }
  await ownerPool.query(
    `REVOKE CREATE ON SCHEMA public FROM ${LEAST_PRIV_ROLE_IDENTIFIER}`,
  );

  leastPrivPool = leastPrivConnection();
  await leastPrivPool.query("SELECT 1");
});

afterAll(async () => {
  if (leastPrivPool) await leastPrivPool.end();
  if (ownerPool) {
    if (publicCreateRevoked) {
      // Restore PUBLIC's CREATE so the database is left as provisioned, in
      // case an operator inspects or reuses it after the run.
      await ownerPool.query(`GRANT CREATE ON SCHEMA public TO PUBLIC`);
    }
    if (leastPrivRoleCreated) {
      await ownerPool.query(`DROP OWNED BY ${LEAST_PRIV_ROLE_IDENTIFIER}`);
      await ownerPool.query(`DROP ROLE ${LEAST_PRIV_ROLE_IDENTIFIER}`);
    }
    await ownerPool.end();
  }
});

describe.runIf(process.env["POSTGRES_URL"])(
  "PostgreSQL vector ops under a least-privilege (USAGE-only) role",
  () => {
    const transientPools: Pool[] = [];

    function ownerBackend(): ReturnType<typeof createPostgresBackend> {
      const pool = new Pool({ connectionString: TEST_DATABASE_URL });
      transientPools.push(pool);
      return createPostgresBackend(drizzle(pool));
    }

    function runtimeBackend(
      schemaProvisioning: "dml-only" | "transactional" = "dml-only",
    ): ReturnType<typeof createPostgresBackend> {
      const pool = leastPrivConnection();
      transientPools.push(pool);
      return createPostgresBackend(drizzle(pool), { schemaProvisioning });
    }

    beforeEach(async () => {
      const pool = requireDefined(ownerPool);
      // Start each test genuinely un-provisioned for this graph.
      await pool.query(`DROP TABLE IF EXISTS "${PER_FIELD_TABLE}"`);
      await pool.query(`DELETE FROM ${CONTRIB_MAT_TABLE} WHERE graph_id = $1`, [
        VecGraph.id,
      ]);
      await pool.query(`DELETE FROM typegraph_nodes WHERE graph_id = $1`, [
        VecGraph.id,
      ]);
    });

    afterEach(async () => {
      while (transientPools.length > 0) {
        const pool = requireDefined(transientPools.pop());
        await pool.end();
      }
    });

    it("the runtime role genuinely lacks CREATE on schema public (control)", async () => {
      await expect(
        requireDefined(leastPrivPool).query(
          `CREATE TABLE tg_lp_probe (id text)`,
        ),
      ).rejects.toMatchObject({ code: "42501" });
    });

    it("pins the adopted schema fence to the caller transaction and refuses DDL under a DML-only role", async () => {
      const pool = leastPrivConnection();
      transientPools.push(pool);
      const db = drizzle(pool);
      const backend = createPostgresBackend(db, {
        schemaProvisioning: "transactional",
      });
      const adopt = requireDefined(backend.adoptSchemaWriteTransaction);
      const slot = {
        graphId: VecGraph.id,
        nodeKind: "Doc",
        fieldPath: "embedding",
        dimensions: 4,
        metric: "cosine",
        indexType: "none",
      } as const;
      const failure = await backend
        .transactionWithNative(async (_target, nativeTx) => {
          const adopted = await adopt(nativeTx, VecGraph.id, {
            waitBudgetMs: 2000,
          });
          const heldLocks = await nativeTx.execute<{
            holds_lock: boolean;
          }>(sql`
            SELECT count(*) > 0 AS holds_lock FROM pg_locks
            WHERE pid = pg_backend_pid() AND locktype = 'advisory'
              AND granted AND mode = 'ExclusiveLock'
          `);
          expect(heldLocks).toMatchObject({ rows: [{ holds_lock: true }] });
          await requireDefined(adopted.backend.ensureVectorSlotContributions)(
            [slot],
            {
              onDrift: "throw",
            },
          );
        })
        .then(
          () => "unexpected success",
          (error: unknown) => error,
        );
      expect(
        [...errorChain(failure)].some(
          (link) =>
            typeof link === "object" &&
            link !== null &&
            "code" in link &&
            link.code === "42501",
        ),
      ).toBe(true);
      const marker = await requireDefined(ownerPool).query(
        `SELECT 1 FROM ${CONTRIB_MAT_TABLE} WHERE graph_id = $1`,
        [VecGraph.id],
      );
      expect(marker.rowCount).toBe(0);
    });

    it("refuses a DML-only role's physical evolution before adopting its fence", async () => {
      await createStoreWithSchema(VecGraph, ownerBackend());
      const backend = runtimeBackend();
      const [store] = await createAdapterStoreWithSchema(VecGraph, backend);
      const before = await backend.getActiveSchema(VecGraph.id);
      const plan = await store.planEvolution(AdoptedVectorExtension);
      expect(plan.status).toBe("change");
      await backend.transactionWithNative(async (target, nativeTx) => {
        await expect(
          store.withEvolvedTransaction(nativeTx, plan, () =>
            Promise.resolve("unreached"),
          ),
        ).rejects.toBeInstanceOf(UnsupportedBackendCapabilityError);
        const heldLocks = await target.execute<{
          advisory_count: number;
        }>(
          asCompiledRowsSql(portableSql`
          SELECT count(*)::integer AS advisory_count FROM pg_locks
          WHERE pid = pg_backend_pid() AND locktype = 'advisory'
            AND granted AND mode = 'ExclusiveLock'
        `),
        );
        expect(heldLocks[0]?.advisory_count).toBe(0);
      });
      expect(await backend.getActiveSchema(VecGraph.id)).toEqual(before);
    });

    it("owner provisions; the USAGE-only role then upserts + searches with zero DDL", async () => {
      // Privileged migrator (owner) creates the per-field table + marker.
      await createStoreWithSchema(VecGraph, ownerBackend());

      // The per-field vector table now exists, owned by the migrator.
      const tableExists = await requireDefined(ownerPool).query<{
        exists: boolean;
      }>(
        `SELECT EXISTS (
           SELECT 1 FROM pg_tables
           WHERE schemaname = 'public' AND tablename = $1
         ) AS exists`,
        [PER_FIELD_TABLE],
      );
      expect(tableExists.rows[0]?.exists).toBe(true);

      // Runtime attaches as the least-privilege role and verifies markers
      // (SELECT-only) — exercising the createVerifiedStore vector gate.
      const [store] = await createVerifiedStore(VecGraph, runtimeBackend());

      // The write that reproduced `permission denied for schema public`
      // before the fix now succeeds: assert marker (SELECT) + INSERT (DML).
      const near = await store.nodes.Doc.create({
        title: "near",
        embedding: [1, 0, 0, 0],
      });
      await store.nodes.Doc.create({ title: "far", embedding: [0, 0, 0, 1] });

      const hits = await store.search.vector("Doc", {
        fieldPath: "embedding",
        queryEmbedding: [1, 0, 0, 0],
        limit: 2,
        metric: "cosine",
      });
      expect(hits.map((hit) => hit.node.id)).toContain(near.id);
      expect(hits[0]?.node.title).toBe("near");
    });

    it("an un-provisioned slot makes the runtime role throw StoreNotInitializedError, not a DDL permission error", async () => {
      // No owner provisioning this time. The hot path asserts the (missing)
      // durable marker via SELECT and refuses loudly — it must NOT attempt
      // CREATE TABLE and surface a raw 42501.
      const store = createStore(VecGraph, runtimeBackend());

      const error = await store.nodes.Doc.create({
        title: "x",
        embedding: [1, 0, 0, 0],
      }).catch((error_: unknown) => error_);

      expect(error).toBeInstanceOf(StoreNotInitializedError);
      expect((error as StoreNotInitializedError).code).toBe(
        "STORE_NOT_INITIALIZED",
      );
    });
  },
);
