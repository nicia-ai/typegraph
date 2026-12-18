/**
 * Verifies that JavaScript edge-batch endpoint lock ordering
 * (`compareNodeRowLockTargets` / `sortUniqueNodeRowLockTargets`, used by
 * `buildInsertEdgesBatchWithSchemaFenceStatement` and `buildAtomicConvergeEdges`)
 * matches PostgreSQL `ORDER BY kind COLLATE "C", id COLLATE "C"` byte-for-byte
 * on UTF-8 databases across ASCII, BMP private-use (`U+E000` range), BMP
 * halfwidth/fullwidth (`U+FFxx`), and astral (`U+1F600`, `U+10000`) code points
 * spanning multiple node kinds.
 *
 * UTF-16 code-unit order (`<`, `.toSorted()`) puts astral surrogate pairs
 * (`0xD800..0xDBFF`) before `U+E000..U+FFFF`, whereas UTF-8 `COLLATE "C"` and
 * `compareCodePoints` order by Unicode scalar value (`ASCII < U+E000 < U+FFxx <
 * U+10000 < U+1F600`). A mismatch between JS edge-batch locking and SQL
 * `COLLATE "C"` node-delete locking would re-open deadlock cycle (a) on
 * non-BMP endpoint identifiers or kinds.
 *
 * Runs on PGlite in the default suite and on server PostgreSQL when
 * `POSTGRES_URL` is set.
 */
import { PGlite } from "@electric-sql/pglite";
import { sql as drizzleSql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { Pool } from "pg";
import { describe, expect, it } from "vitest";

import {
  compareNodeRowLockTargets,
  type NodeRowLockTarget,
  sortUniqueNodeRowLockTargets,
} from "../src/backend/capabilities/node-row-lock-plan";
import { generatePostgresMigrationSQL } from "../src/backend/drizzle/ddl";
import {
  buildAtomicConvergeEdges,
  buildInsertEdgesBatchReturningWithSchemaFence,
} from "../src/backend/drizzle/operations/edges";
import { NODE_ROW_LOCK_CLAUSES } from "../src/backend/drizzle/operations/strategy";
import { tables as postgresTables } from "../src/backend/drizzle/schema/postgres";
import type { InsertEdgeParams } from "../src/backend/types";
import { requireDefined } from "../src/utils/presence";
import { provisionPostgresTestDatabase } from "./postgres-test-database";

const TEST_DATABASE_URL = await provisionPostgresTestDatabase(import.meta.url);

const GRAPH_ID = "lock-order-collation-parity";
const TIMESTAMP = "2026-12-17T00:00:00.000Z";

/**
 * Kinds and ids intentionally mix ASCII (upper + lower), U+E000 private-use,
 * U+FFxx fullwidth/replacement, and astral (U+10000, U+1F600) characters in
 * scrambled input order so default UTF-16 `<` / `.toSorted()` disagrees with
 * UTF-8 `COLLATE "C"` on both `kind` and `id`.
 */
const KINDS = [
  "Kind_\u{1F600}",
  "Kind_\uFF21",
  "Kind_\uE000",
  "Kind_a",
  "Kind_A",
] as const;

const IDS = [
  "id-\u{1F600}-grin",
  "id-\uFF01-bang",
  "id-\uE000-pua",
  "id-\u{10000}-linear",
  "id-\uFF9F-half",
  "id-\uE123-pua2",
  "id-z-ascii",
  "id-A-ascii",
  "id-0-ascii",
] as const;

const ALL_TARGETS: readonly NodeRowLockTarget[] = KINDS.flatMap((kind) =>
  IDS.map((id) => ({ kind, id })),
);

type QueryExecutor = Readonly<{
  execDdl: (ddl: string) => Promise<void>;
  query: <T extends Record<string, unknown>>(
    text: string,
    values?: readonly unknown[],
  ) => Promise<readonly T[]>;
}>;

function buildEdgesCoveringAllTargets(
  targets: readonly NodeRowLockTarget[],
): readonly InsertEdgeParams[] {
  const edges: InsertEdgeParams[] = [];
  for (let index = 0; index < targets.length; index += 1) {
    const from = requireDefined(targets[index]);
    const to = requireDefined(targets[(index * 7 + 3) % targets.length]);
    edges.push({
      graphId: GRAPH_ID,
      id: `edge-${String(index).padStart(3, "0")}`,
      kind: "links",
      fromKind: from.kind,
      fromId: from.id,
      toKind: to.kind,
      toId: to.id,
      props: { index },
    });
  }
  return edges;
}

function utf16CompareTargets(
  left: NodeRowLockTarget,
  right: NodeRowLockTarget,
): number {
  if (left.kind !== right.kind) return left.kind < right.kind ? -1 : 1;
  if (left.id !== right.id) return left.id < right.id ? -1 : 1;
  return 0;
}

function extractUnnestEndpointArrays(
  params: readonly unknown[],
): Readonly<{ kindsArray: string; idsArray: string }> {
  // Single-graph batch binds: [ts, graphId, expectedVersion, kindsArray, idsArray, ...]
  const kindsArray = params[3];
  const idsArray = params[4];
  if (typeof kindsArray !== "string" || typeof idsArray !== "string") {
    throw new TypeError(
      `Expected PG text[] bind strings at params[3..4], got ${typeof kindsArray}, ${typeof idsArray}`,
    );
  }
  return { kindsArray, idsArray };
}

async function verifyCollationParity(executor: QueryExecutor): Promise<void> {
  const encodingRows = await executor.query<{ server_encoding: string }>(
    "SHOW server_encoding",
  );
  // eslint-disable-next-line unicorn/text-encoding-identifier-case -- PostgreSQL SHOW server_encoding returns uppercase "UTF8".
  expect(encodingRows[0]?.server_encoding).toBe("UTF8");

  await executor.execDdl(
    generatePostgresMigrationSQL().replaceAll(
      /CREATE EXTENSION IF NOT EXISTS (vector|pg_trgm);/g,
      "",
    ),
  );

  await executor.query(`DELETE FROM typegraph_edges WHERE graph_id = $1`, [
    GRAPH_ID,
  ]);
  await executor.query(`DELETE FROM typegraph_nodes WHERE graph_id = $1`, [
    GRAPH_ID,
  ]);
  await executor.query(
    `DELETE FROM typegraph_schema_versions WHERE graph_id = $1`,
    [GRAPH_ID],
  );

  await executor.query(
    `INSERT INTO typegraph_schema_versions
       (graph_id, version, schema_hash, schema_doc, created_at, is_active)
     VALUES ($1, 1, 'hash-1', '{}'::jsonb, $2, TRUE)`,
    [GRAPH_ID, TIMESTAMP],
  );

  for (const target of ALL_TARGETS) {
    await executor.query(
      `INSERT INTO typegraph_nodes
         (graph_id, kind, id, props, version, valid_from, created_at, updated_at)
       VALUES ($1, $2, $3, '{}'::jsonb, 1, $4, $4, $4)`,
      [GRAPH_ID, target.kind, target.id, TIMESTAMP],
    );
  }

  // Ground-truth PostgreSQL COLLATE "C" order — the exact order used by
  // nodeRowLockOrderBy in node-delete row-locking queries.
  const pgOrdered = await executor.query<{ kind: string; id: string }>(
    `SELECT kind, id
       FROM typegraph_nodes
      WHERE graph_id = $1
      ORDER BY kind COLLATE "C", id COLLATE "C"`,
    [GRAPH_ID],
  );
  expect(pgOrdered).toHaveLength(ALL_TARGETS.length);

  // Sanity check: default UTF-16 `<` / `.toSorted()` MUST disagree on this
  // corpus so replacing compareNodeRowLockTargets with UTF-16 comparison is
  // guaranteed to fail this test.
  const utf16Ordered = [...ALL_TARGETS].toSorted((left, right) =>
    utf16CompareTargets(left, right),
  );
  expect(utf16Ordered).not.toEqual(pgOrdered);

  // 1. Direct comparator + deduplicating sort helper.
  const jsSorted = sortUniqueNodeRowLockTargets([
    ...ALL_TARGETS,
    ...ALL_TARGETS,
  ]);
  expect(jsSorted).toEqual(pgOrdered);
  const directSorted = [...ALL_TARGETS].toSorted((left, right) =>
    compareNodeRowLockTargets(left, right),
  );
  expect(directSorted).toEqual(pgOrdered);

  // 2. Exact unnest array order emitted by buildInsertEdgesBatchReturningWithSchemaFence
  //    AND end-to-end execution of that statement against the seeded nodes.
  const edgeParams = buildEdgesCoveringAllTargets(ALL_TARGETS);
  const dialect = new PgDialect();
  const insertBatchRendered = dialect.sqlToQuery(
    buildInsertEdgesBatchReturningWithSchemaFence(
      postgresTables,
      "postgres",
      edgeParams,
      TIMESTAMP,
      { graphId: GRAPH_ID, expectedVersion: 1 },
      drizzleSql`FOR SHARE`,
      NODE_ROW_LOCK_CLAUSES.postgres.edgeEndpoint,
    ),
  );
  const insertArrays = extractUnnestEndpointArrays(insertBatchRendered.params);
  const unnestedInsertOrder = await executor.query<{
    kind: string;
    id: string;
  }>(
    `SELECT kind, id
       FROM unnest(CAST($1 AS text[]), CAST($2 AS text[]))
            WITH ORDINALITY AS ek(kind, id, ord)
      ORDER BY ord`,
    [insertArrays.kindsArray, insertArrays.idsArray],
  );
  expect(unnestedInsertOrder).toEqual(pgOrdered);

  const insertedRows = await executor.query<{ id: string }>(
    insertBatchRendered.sql,
    insertBatchRendered.params,
  );
  expect(insertedRows).toHaveLength(edgeParams.length);

  // 3. Exact unnest array order emitted by buildAtomicConvergeEdges.
  const convergeRendered = dialect.sqlToQuery(
    buildAtomicConvergeEdges(
      postgresTables,
      "postgres",
      {
        entries: edgeParams.map((edge, index) => ({
          params: {
            ...edge,
            id: `converge-edge-${String(index).padStart(3, "0")}`,
            matchIdentity: {
              name: "slot",
              key: JSON.stringify([index]),
            },
          },
          match: {
            kind: "durable",
            identity: {
              name: "slot",
              key: JSON.stringify([index]),
            },
          },
        })),
        timestamp: TIMESTAMP,
        schemaFence: { graphId: GRAPH_ID, expectedVersion: 1 },
        schemaLockClause: drizzleSql`FOR SHARE`,
      },
      NODE_ROW_LOCK_CLAUSES.postgres.edgeEndpoint,
    ),
  );
  const convergeArrays = extractUnnestEndpointArrays(convergeRendered.params);
  const unnestedConvergeOrder = await executor.query<{
    kind: string;
    id: string;
  }>(
    `SELECT kind, id
       FROM unnest(CAST($1 AS text[]), CAST($2 AS text[]))
            WITH ORDINALITY AS ek(kind, id, ord)
      ORDER BY ord`,
    [convergeArrays.kindsArray, convergeArrays.idsArray],
  );
  expect(unnestedConvergeOrder).toEqual(pgOrdered);
}

describe('PostgreSQL edge-batch endpoint lock order vs COLLATE "C"', () => {
  it("matches PostgreSQL COLLATE C on UTF8 across ASCII, U+E000, U+FFxx, and astral code points (PGlite)", async () => {
    const client = await PGlite.create();
    try {
      await verifyCollationParity({
        execDdl: async (ddl) => {
          await client.exec(ddl);
        },
        query: async <T extends Record<string, unknown>>(
          text: string,
          values?: readonly unknown[],
        ) => {
          const result = await client.query<T>(
            text,
            values === undefined ? undefined : [...values],
          );
          return result.rows;
        },
      });
    } finally {
      await client.close();
    }
  });

  it.runIf(process.env["POSTGRES_URL"] !== undefined)(
    "matches PostgreSQL COLLATE C on UTF8 across ASCII, U+E000, U+FFxx, and astral code points (server PostgreSQL)",
    async () => {
      const pool = new Pool({ connectionString: TEST_DATABASE_URL });
      try {
        await verifyCollationParity({
          execDdl: async (ddl) => {
            await pool.query(ddl);
          },
          query: async <T extends Record<string, unknown>>(
            text: string,
            values?: readonly unknown[],
          ) => {
            const result = await pool.query<T>(
              text,
              values === undefined ? undefined : [...values],
            );
            return result.rows;
          },
        });
      } finally {
        await pool.end();
      }
    },
  );
});
