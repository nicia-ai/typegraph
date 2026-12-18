/**
 * Outcome-equivalence pin for the PostgreSQL/PGlite ordered-endpoint batch
 * rewrite (`buildInsertEdgesBatchWithSchemaFence`,
 * `buildInsertEdgesBatchReturningWithSchemaFence`, and
 * `buildAtomicConvergeEdges`).
 *
 * Runs identical batches on two fresh PGlite databases — one wired to main's
 * pre-rewrite SQL builders (the oracle below) and one running the current
 * production builders — and asserts identical persisted rows, identical
 * RETURNING rows and order, and identical error class, code, details, and
 * message for every failure mode.
 */
import { getTableName, type SQL, sql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { z } from "zod";

import {
  createStoreWithSchema,
  defineEdge,
  defineGraph,
  defineNode,
  TypeGraphError,
} from "../src";
import type * as EdgesOperations from "../src/backend/drizzle/operations/edges";
import {
  type AtomicConvergeEdgesParams,
  buildAtomicConvergeEdges,
  buildInsertEdgesBatchReturningWithSchemaFence,
  buildInsertEdgesBatchWithSchemaFence,
} from "../src/backend/drizzle/operations/edges";
import {
  castBoundValueForColumn,
  edgeColumnList,
  qualifiedColumn,
  type RowLockClause,
  sqlNull,
  type Tables,
} from "../src/backend/drizzle/operations/shared";
import { NODE_ROW_LOCK_CLAUSES } from "../src/backend/drizzle/operations/strategy";
import { tables as postgresTables } from "../src/backend/drizzle/schema/postgres";
import { createPostgresBackend } from "../src/backend/postgres";
import {
  createLocalPgliteBackend,
  type LocalPgliteBackendResult,
} from "../src/backend/postgres/pglite";
import type {
  InsertEdgeParams,
  SchemaWriteFenceParams,
} from "../src/backend/types";
import { CompilerInvariantError } from "../src/errors";
import { resolveStampedValidityLowerBound } from "../src/utils/date";

type BuilderMode = "current" | "main-oracle";

const oracleControl: {
  mode: BuilderMode;
  invoked: string[];
} = {
  mode: "current",
  invoked: [],
};

function buildMainOracleInsertEdgesBatchStatement(
  tables: Tables,
  params: readonly InsertEdgeParams[],
  timestamp: string,
  schemaFence: SchemaWriteFenceParams,
  schemaLockClause: SQL,
  endpointLock: RowLockClause,
  returning: boolean,
): SQL {
  const { edges, nodes, schemaVersions } = tables;
  const inputColumns = [
    edges.graphId,
    edges.id,
    edges.kind,
    edges.fromKind,
    edges.fromId,
    edges.toKind,
    edges.toId,
    edges.props,
    edges.matchIdentityName,
    edges.matchIdentityKey,
    edges.validFrom,
    edges.validTo,
    edges.createdAt,
    edges.updatedAt,
  ];
  const inputColumnList = sql.raw(
    inputColumns
      .map((column) => `"${column.name.replaceAll('"', '""')}"`)
      .join(", "),
  );
  const inputSelect = sql.join(
    inputColumns.map((column) =>
      sql.raw(`"valid_rows"."${column.name.replaceAll('"', '""')}"`),
    ),
    sql`, `,
  );
  const sentinelSelect = sql.join(
    inputColumns.map((column) =>
      column === edges.id ?
        castBoundValueForColumn(column, sql.raw("NULL"))
      : sql.raw(`"input_rows"."${column.name.replaceAll('"', '""')}"`),
    ),
    sql`, `,
  );
  const values = params.map((edgeParams) => {
    const storedLowerBound = resolveStampedValidityLowerBound(
      edgeParams.validFrom,
      edgeParams.validTo,
      timestamp,
    );
    return sql`
      (
            ${castBoundValueForColumn(edges.graphId, edgeParams.graphId)},
            ${castBoundValueForColumn(edges.id, edgeParams.id)},
            ${castBoundValueForColumn(edges.kind, edgeParams.kind)},
            ${castBoundValueForColumn(edges.fromKind, edgeParams.fromKind)},
            ${castBoundValueForColumn(edges.fromId, edgeParams.fromId)},
            ${castBoundValueForColumn(edges.toKind, edgeParams.toKind)},
            ${castBoundValueForColumn(edges.toId, edgeParams.toId)},
            ${castBoundValueForColumn(edges.props, JSON.stringify(edgeParams.props))},
            ${castBoundValueForColumn(edges.matchIdentityName, sqlNull(edgeParams.matchIdentity?.name))},
            ${castBoundValueForColumn(edges.matchIdentityKey, sqlNull(edgeParams.matchIdentity?.key))},
            ${castBoundValueForColumn(edges.validFrom, sqlNull(storedLowerBound))},
            ${castBoundValueForColumn(edges.validTo, sqlNull(edgeParams.validTo))},
            ${castBoundValueForColumn(edges.createdAt, timestamp)},
            ${castBoundValueForColumn(edges.updatedAt, timestamp)}
          )
    `;
  });
  const durableRowCount = params.filter(
    (edgeParams) => edgeParams.matchIdentity !== undefined,
  ).length;
  if (durableRowCount !== 0 && durableRowCount !== params.length) {
    throw new CompilerInvariantError(
      "An atomic edge batch cannot mix durable and ordinary rows.",
    );
  }
  const durableConflictRefusal =
    durableRowCount === 0 ?
      sql``
    : sql`
      ON CONFLICT (
        ${sql.identifier(edges.graphId.name)},
        ${sql.identifier(edges.kind.name)},
        ${sql.identifier(edges.matchIdentityName.name)},
        ${sql.identifier(edges.matchIdentityKey.name)}
      ) DO UPDATE SET ${sql.identifier(edges.createdAt.name)} = NULL
    `;
  const result = returning ? sql`RETURNING *` : sql`RETURNING 1 AS "inserted"`;

  return sql`
    WITH "schema_fence" AS (
      SELECT ${schemaVersions.version}
      FROM ${schemaVersions}
      WHERE ${schemaVersions.graphId} = ${schemaFence.graphId}
        AND ${schemaVersions.version} = ${schemaFence.expectedVersion}
        AND ${schemaVersions.isActive} = TRUE
      ${schemaLockClause}
    ), "input_rows" (${inputColumnList}) AS (
      VALUES ${sql.join(values, sql`, `)}
    ), "valid_rows" AS (
      SELECT "input_rows".*
      FROM "input_rows"
      CROSS JOIN "schema_fence"
      WHERE EXISTS (
        SELECT 1
        FROM ${nodes} AS "from_node"
        WHERE ${qualifiedColumn("from_node", nodes.graphId)} = ${qualifiedColumn("input_rows", edges.graphId)}
          AND ${qualifiedColumn("from_node", nodes.kind)} = ${qualifiedColumn("input_rows", edges.fromKind)}
          AND ${qualifiedColumn("from_node", nodes.id)} = ${qualifiedColumn("input_rows", edges.fromId)}
          AND ${qualifiedColumn("from_node", nodes.deletedAt)} IS NULL
        ${endpointLock(["from_node"])}
      )
        AND EXISTS (
          SELECT 1
          FROM ${nodes} AS "to_node"
          WHERE ${qualifiedColumn("to_node", nodes.graphId)} = ${qualifiedColumn("input_rows", edges.graphId)}
            AND ${qualifiedColumn("to_node", nodes.kind)} = ${qualifiedColumn("input_rows", edges.toKind)}
            AND ${qualifiedColumn("to_node", nodes.id)} = ${qualifiedColumn("input_rows", edges.toId)}
            AND ${qualifiedColumn("to_node", nodes.deletedAt)} IS NULL
          ${endpointLock(["to_node"])}
        )
    ), "invalid_endpoint" AS (
      SELECT 1 AS "present"
      FROM "input_rows"
      CROSS JOIN "schema_fence"
      WHERE (SELECT COUNT(*) FROM "valid_rows") <> (SELECT COUNT(*) FROM "input_rows")
      LIMIT 1
    )
    INSERT INTO ${edges} (${edgeColumnList(edges)})
    SELECT ${inputSelect}
    FROM "valid_rows"
    UNION ALL
    SELECT ${sentinelSelect}
    FROM "input_rows"
    CROSS JOIN "invalid_endpoint"
    LIMIT (SELECT COUNT(*) FROM "valid_rows") + (SELECT COUNT(*) FROM "invalid_endpoint")
    ${durableConflictRefusal}
    ${result}
  `;
}

function buildMainOracleAtomicConvergeEdges(
  tables: Tables,
  input: AtomicConvergeEdgesParams,
  endpointLock: RowLockClause,
): SQL {
  const { edges, nodes, schemaVersions } = tables;
  const { entries, timestamp, schemaFence, schemaLockClause } = input;
  const columns = edgeColumnList(edges);
  const inputColumns = [
    edges.graphId,
    edges.id,
    edges.kind,
    edges.fromKind,
    edges.fromId,
    edges.toKind,
    edges.toId,
    edges.props,
    edges.matchIdentityName,
    edges.matchIdentityKey,
    edges.validFrom,
    edges.validTo,
    edges.createdAt,
    edges.updatedAt,
  ];
  const inputColumnList = sql.raw(
    inputColumns
      .map((column) => `"${column.name.replaceAll('"', '""')}"`)
      .join(", "),
  );
  const values = sql.join(
    entries.map((entry) => {
      const { params, match } = entry;
      if (match.kind !== "durable") {
        throw new CompilerInvariantError(
          "Atomic edge convergence received a dynamic match key.",
        );
      }
      return sql`
        (
                ${castBoundValueForColumn(edges.graphId, params.graphId)},
                ${castBoundValueForColumn(edges.id, params.id)},
                ${castBoundValueForColumn(edges.kind, params.kind)},
                ${castBoundValueForColumn(edges.fromKind, params.fromKind)},
                ${castBoundValueForColumn(edges.fromId, params.fromId)},
                ${castBoundValueForColumn(edges.toKind, params.toKind)},
                ${castBoundValueForColumn(edges.toId, params.toId)},
                ${castBoundValueForColumn(edges.props, JSON.stringify(params.props))},
                ${castBoundValueForColumn(edges.matchIdentityName, match.identity.name)},
                ${castBoundValueForColumn(edges.matchIdentityKey, match.identity.key)},
                ${castBoundValueForColumn(edges.validFrom, sqlNull(resolveStampedValidityLowerBound(params.validFrom, params.validTo, timestamp)))},
                ${castBoundValueForColumn(edges.validTo, sqlNull(params.validTo))},
                ${castBoundValueForColumn(edges.createdAt, timestamp)},
                ${castBoundValueForColumn(edges.updatedAt, timestamp)}
              )
      `;
    }),
    sql`, `,
  );
  const inputSelect = sql.join(
    inputColumns.map((column) =>
      sql.raw(`"write_rows"."${column.name.replaceAll('"', '""')}"`),
    ),
    sql`, `,
  );
  const sentinelSelect = sql.join(
    inputColumns.map((column) =>
      column === edges.id ?
        castBoundValueForColumn(column, sql.raw("NULL"))
      : sql.raw(`"input_rows"."${column.name.replaceAll('"', '""')}"`),
    ),
    sql`, `,
  );
  const endpointPredicate = sql`
    EXISTS (
      SELECT 1 FROM ${nodes} AS "from_node"
      CROSS JOIN ${nodes} AS "to_node"
      WHERE ${qualifiedColumn("from_node", nodes.graphId)} = ${qualifiedColumn("input_rows", edges.graphId)}
        AND ${qualifiedColumn("from_node", nodes.kind)} = ${qualifiedColumn("input_rows", edges.fromKind)}
        AND ${qualifiedColumn("from_node", nodes.id)} = ${qualifiedColumn("input_rows", edges.fromId)}
        AND ${qualifiedColumn("from_node", nodes.deletedAt)} IS NULL
        AND ${qualifiedColumn("to_node", nodes.graphId)} = ${qualifiedColumn("input_rows", edges.graphId)}
        AND ${qualifiedColumn("to_node", nodes.kind)} = ${qualifiedColumn("input_rows", edges.toKind)}
        AND ${qualifiedColumn("to_node", nodes.id)} = ${qualifiedColumn("input_rows", edges.toId)}
        AND ${qualifiedColumn("to_node", nodes.deletedAt)} IS NULL
      ${endpointLock(["from_node", "to_node"])}
    )
  `;
  const identityOwnerPredicate = sql`
    EXISTS (
      SELECT 1
      FROM ${edges} AS "identity_owner"
      WHERE ${qualifiedColumn("identity_owner", edges.graphId)} = ${qualifiedColumn("input_rows", edges.graphId)}
        AND ${qualifiedColumn("identity_owner", edges.kind)} = ${qualifiedColumn("input_rows", edges.kind)}
        AND ${qualifiedColumn("identity_owner", edges.matchIdentityName)} = ${qualifiedColumn("input_rows", edges.matchIdentityName)}
        AND ${qualifiedColumn("identity_owner", edges.matchIdentityKey)} = ${qualifiedColumn("input_rows", edges.matchIdentityKey)}
      ${endpointLock(["identity_owner"])}
    )
  `;
  const fence = sql`
    SELECT ${schemaVersions.version}
    FROM ${schemaVersions}
    WHERE ${schemaVersions.graphId} = ${schemaFence.graphId}
      AND ${schemaVersions.version} = ${schemaFence.expectedVersion}
      AND ${schemaVersions.isActive} = TRUE
    ${schemaLockClause}
  `;
  return sql`
    WITH "schema_fence" AS (${fence}),
    "input_rows" (${inputColumnList}) AS (VALUES ${values}),
    "valid_rows" AS (
      SELECT "input_rows".*
      FROM "input_rows"
      CROSS JOIN "schema_fence"
      WHERE ${endpointPredicate} OR ${identityOwnerPredicate}
    ),
    "invalid_rows" AS (
      SELECT "input_rows".*
      FROM "input_rows"
      CROSS JOIN "schema_fence"
      WHERE NOT (${endpointPredicate} OR ${identityOwnerPredicate})
    ), "write_rows" AS (
      SELECT * FROM "valid_rows"
      UNION ALL
      SELECT ${sentinelSelect}
      FROM "invalid_rows" AS "input_rows"
    )
    INSERT INTO ${edges} (${columns})
    SELECT ${inputSelect} FROM "write_rows"
    WHERE TRUE
    ON CONFLICT (
      ${sql.identifier(edges.graphId.name)},
      ${sql.identifier(edges.kind.name)},
      ${sql.identifier(edges.matchIdentityName.name)},
      ${sql.identifier(edges.matchIdentityKey.name)}
    ) DO UPDATE SET
      ${sql.identifier(edges.matchIdentityKey.name)} = excluded.${sql.identifier(edges.matchIdentityKey.name)},
      ${sql.identifier(edges.createdAt.name)} = CASE
        WHEN ${edges.id} = excluded.${sql.identifier(edges.id.name)} THEN NULL
        ELSE ${edges.createdAt}
      END
    RETURNING *
  `;
}

vi.mock("../src/backend/drizzle/operations/edges", async (importOriginal) => {
  const actual = await importOriginal<typeof EdgesOperations>();
  return {
    ...actual,
    buildInsertEdgesBatchWithSchemaFence: (
      tables: Tables,
      dialect: "postgres" | "sqlite",
      params: readonly InsertEdgeParams[],
      timestamp: string,
      schemaFence: SchemaWriteFenceParams,
      schemaLockClause: SQL,
      endpointLock: RowLockClause,
    ) => {
      oracleControl.invoked.push("batch-count");
      if (oracleControl.mode === "main-oracle") {
        return buildMainOracleInsertEdgesBatchStatement(
          tables,
          params,
          timestamp,
          schemaFence,
          schemaLockClause,
          endpointLock,
          false,
        );
      }
      return actual.buildInsertEdgesBatchWithSchemaFence(
        tables,
        dialect,
        params,
        timestamp,
        schemaFence,
        schemaLockClause,
        endpointLock,
      );
    },
    buildInsertEdgesBatchReturningWithSchemaFence: (
      tables: Tables,
      dialect: "postgres" | "sqlite",
      params: readonly InsertEdgeParams[],
      timestamp: string,
      schemaFence: SchemaWriteFenceParams,
      schemaLockClause: SQL,
      endpointLock: RowLockClause,
    ) => {
      oracleControl.invoked.push("batch-returning");
      if (oracleControl.mode === "main-oracle") {
        return buildMainOracleInsertEdgesBatchStatement(
          tables,
          params,
          timestamp,
          schemaFence,
          schemaLockClause,
          endpointLock,
          true,
        );
      }
      return actual.buildInsertEdgesBatchReturningWithSchemaFence(
        tables,
        dialect,
        params,
        timestamp,
        schemaFence,
        schemaLockClause,
        endpointLock,
      );
    },
    buildAtomicConvergeEdges: (
      tables: Tables,
      dialect: "postgres" | "sqlite",
      input: AtomicConvergeEdgesParams,
      endpointLock: RowLockClause,
    ) => {
      oracleControl.invoked.push("atomic-converge");
      if (oracleControl.mode === "main-oracle") {
        return buildMainOracleAtomicConvergeEdges(tables, input, endpointLock);
      }
      return actual.buildAtomicConvergeEdges(
        tables,
        dialect,
        input,
        endpointLock,
      );
    },
  };
});

const Item = defineNode("Item", {
  schema: z.object({
    code: z.string(),
    label: z.string(),
  }),
});

const links = defineEdge("links", {
  schema: z.object({ tag: z.string() }),
});

const uniqueLinks = defineEdge("uniqueLinks", {
  schema: z.object({ tag: z.string() }),
});

const durableLinks = defineEdge("durableLinks", {
  schema: z.object({ tag: z.string() }),
});

const oneLinks = defineEdge("oneLinks", {
  schema: z.object({ tag: z.string() }),
});

const graph = defineGraph({
  id: "edge-batch-equivalence",
  nodes: {
    Item: {
      type: Item,
      unique: [
        {
          name: "item_code",
          fields: ["code"],
          scope: "kind",
          collation: "binary",
        },
      ],
    },
  },
  edges: {
    links: {
      type: links,
      from: [Item],
      to: [Item],
    },
    uniqueLinks: {
      type: uniqueLinks,
      from: [Item],
      to: [Item],
    },
    durableLinks: {
      type: durableLinks,
      from: [Item],
      to: [Item],
      matchIdentity: { name: "tag", fields: ["tag"] },
    },
    oneLinks: {
      type: oneLinks,
      from: [Item],
      to: [Item],
      cardinality: "one",
    },
  },
});

type PersistedEdge = Readonly<{
  id: string;
  kind: string;
  from_kind: string;
  from_id: string;
  to_kind: string;
  to_id: string;
  props: unknown;
  match_identity_name: string | null;
  match_identity_key: string | null;
  deleted_at: unknown;
}>;

type NormalizedOutcome<T> =
  | Readonly<{
      status: "ok";
      value: T;
      persisted: readonly PersistedEdge[];
    }>
  | Readonly<{
      status: "error";
      constructorName: string;
      code: string | undefined;
      message: string;
      details: unknown;
      persisted: readonly PersistedEdge[];
    }>;

function normalizeError(error: unknown): Readonly<{
  constructorName: string;
  code: string | undefined;
  message: string;
  details: unknown;
}> {
  if (error instanceof TypeGraphError) {
    return {
      constructorName: error.constructor.name,
      code: error.code,
      message: error.message,
      details: error.details,
    };
  }
  if (error instanceof Error) {
    const record = error as Error & {
      code?: unknown;
      constraint?: unknown;
      detail?: unknown;
    };
    const constraint =
      typeof record.constraint === "string" ? record.constraint : undefined;
    const detail =
      typeof record.detail === "string" ? record.detail : undefined;
    return {
      constructorName: error.constructor.name,
      code: typeof record.code === "string" ? record.code : undefined,
      message: error.message,
      details:
        constraint === undefined && detail === undefined ?
          undefined
        : {
            ...(constraint === undefined ? {} : { constraint }),
            ...(detail === undefined ? {} : { detail }),
          },
    };
  }
  return {
    constructorName: typeof error,
    code: undefined,
    message: String(error),
    details: undefined,
  };
}

function expectOk<T>(
  outcome: NormalizedOutcome<T>,
): Extract<NormalizedOutcome<T>, { status: "ok" }> {
  expect(outcome.status).toBe("ok");
  if (outcome.status !== "ok") {
    throw new Error(`Expected ok outcome, got error: ${outcome.message}`);
  }
  return outcome;
}

function expectError<T>(
  outcome: NormalizedOutcome<T>,
): Extract<NormalizedOutcome<T>, { status: "error" }> {
  expect(outcome.status).toBe("error");
  if (outcome.status !== "error") {
    throw new Error("Expected error outcome, got ok");
  }
  return outcome;
}

function normalizeEdgeOutput(
  edge: Readonly<{
    id: string;
    kind: string;
    fromKind: string;
    fromId: string;
    toKind: string;
    toId: string;
    tag: string;
  }>,
) {
  return {
    id: edge.id,
    kind: edge.kind,
    fromKind: edge.fromKind,
    fromId: edge.fromId,
    toKind: edge.toKind,
    toId: edge.toId,
    tag: edge.tag,
  };
}

function compilePg(query: SQL) {
  return new PgDialect().sqlToQuery(query);
}

describe("PostgreSQL/PGlite edge-batch outcome equivalence against main", () => {
  let oracleDb: LocalPgliteBackendResult;
  let currentDb: LocalPgliteBackendResult;

  beforeAll(async () => {
    oracleDb = await createLocalPgliteBackend({ vector: false });
    currentDb = await createLocalPgliteBackend({ vector: false });
  });

  afterAll(async () => {
    await Promise.all([oracleDb.backend.close(), currentDb.backend.close()]);
  });

  async function resetDatabase(instance: LocalPgliteBackendResult) {
    await instance.client.exec(
      `TRUNCATE ${getTableName(postgresTables.edgeClaims)}, ` +
        `${getTableName(postgresTables.edges)}, ` +
        `${getTableName(postgresTables.nodes)}, ` +
        `${getTableName(postgresTables.uniques)}, ` +
        getTableName(postgresTables.schemaVersions),
    );
  }

  async function snapshotEdges(
    instance: LocalPgliteBackendResult,
    options?: Readonly<{ normalizeGeneratedIds?: readonly string[] }>,
  ): Promise<readonly PersistedEdge[]> {
    const fixedIds =
      options?.normalizeGeneratedIds === undefined ?
        undefined
      : new Set(options.normalizeGeneratedIds);
    const result = await instance.client.query<PersistedEdge>(
      `SELECT id, kind, from_kind, from_id, to_kind, to_id, props, match_identity_name, match_identity_key, deleted_at
         FROM ${getTableName(postgresTables.edges)}
        WHERE graph_id = $1
        ORDER BY kind, from_kind, from_id, to_kind, to_id, match_identity_key NULLS FIRST, id`,
      [graph.id],
    );
    if (fixedIds === undefined) return result.rows;
    return result.rows.map((row) => ({
      ...row,
      id: fixedIds.has(row.id) ? row.id : "<generated>",
    }));
  }

  beforeEach(async () => {
    await Promise.all([resetDatabase(oracleDb), resetDatabase(currentDb)]);
  });

  async function seedCommonNodes(instance: LocalPgliteBackendResult) {
    const rootBackend = createPostgresBackend(instance.db, { vector: false });
    expect(rootBackend.capabilities.execution.atomicBatch).toBe("root");
    const [store] = await createStoreWithSchema(graph, rootBackend);
    const n1 = await store.nodes.Item.create(
      { code: "c1", label: "one" },
      { id: "n1" },
    );
    const n2 = await store.nodes.Item.create(
      { code: "c2", label: "two" },
      { id: "n2" },
    );
    const n3 = await store.nodes.Item.create(
      { code: "c3", label: "three" },
      { id: "n3" },
    );
    const nDel = await store.nodes.Item.create(
      { code: "c4", label: "deleted" },
      { id: "n4" },
    );
    await store.nodes.Item.delete(nDel.id);
    return { store, n1, n2, n3, nDel };
  }

  async function assertEquivalentStoreRun<T>(
    expectedBuilder: "batch-count" | "batch-returning" | "atomic-converge",
    run: (seeded: Awaited<ReturnType<typeof seedCommonNodes>>) => Promise<T>,
    options?: Readonly<{ normalizeGeneratedIds?: readonly string[] }>,
  ): Promise<NormalizedOutcome<T>> {
    async function executeOne(
      mode: BuilderMode,
      instance: LocalPgliteBackendResult,
    ): Promise<NormalizedOutcome<T>> {
      const seeded = await seedCommonNodes(instance);
      oracleControl.mode = mode;
      oracleControl.invoked = [];
      let outcome: NormalizedOutcome<T>;
      try {
        const value = await run(seeded);
        outcome = {
          status: "ok",
          value,
          persisted: await snapshotEdges(instance, options),
        };
      } catch (error) {
        outcome = {
          status: "error",
          ...normalizeError(error),
          persisted: await snapshotEdges(instance, options),
        };
      } finally {
        oracleControl.mode = "current";
      }
      expect(oracleControl.invoked).toContain(expectedBuilder);
      return outcome;
    }

    const oracleOutcome = await executeOne("main-oracle", oracleDb);
    const currentOutcome = await executeOne("current", currentDb);
    expect(currentOutcome).toEqual(oracleOutcome);
    return currentOutcome;
  }

  async function assertEquivalentDirectSql(
    buildOracle: () => SQL,
    buildCurrent: () => SQL,
    setup?: (instance: LocalPgliteBackendResult) => Promise<void>,
  ) {
    async function runDirect(
      instance: LocalPgliteBackendResult,
      buildQuery: () => SQL,
    ): Promise<NormalizedOutcome<readonly Record<string, unknown>[]>> {
      await seedCommonNodes(instance);
      if (setup !== undefined) await setup(instance);
      const compiled = compilePg(buildQuery());
      try {
        const result = await instance.client.query<Record<string, unknown>>(
          compiled.sql,
          compiled.params,
        );
        return {
          status: "ok",
          value: result.rows,
          persisted: await snapshotEdges(instance),
        };
      } catch (error) {
        return {
          status: "error",
          ...normalizeError(error),
          persisted: await snapshotEdges(instance),
        };
      }
    }

    const oracleOutcome = await runDirect(oracleDb, buildOracle);
    const currentOutcome = await runDirect(currentDb, buildCurrent);
    expect(currentOutcome).toEqual(oracleOutcome);
    return currentOutcome;
  }

  it("matches main on valid batches with duplicate endpoints, self-loops, and exact RETURNING order", async () => {
    const bulkCreateResult = await assertEquivalentStoreRun(
      "batch-returning",
      async ({ store, n1, n2, n3 }) => {
        const created = await store.edges.links.bulkCreate([
          { id: "e-z", from: n3, to: n1, props: { tag: "desc" } },
          { id: "e-loop", from: n2, to: n2, props: { tag: "self" } },
          { id: "e-a", from: n3, to: n2, props: { tag: "dup-from" } },
          { id: "e-m", from: n1, to: n3, props: { tag: "dup-both" } },
        ]);
        return created.map((edge) => normalizeEdgeOutput(edge));
      },
    );
    const bulkCreateOk = expectOk(bulkCreateResult);
    expect(bulkCreateOk.value.map((edge) => edge.id)).toEqual([
      "e-z",
      "e-loop",
      "e-a",
      "e-m",
    ]);

    await Promise.all([resetDatabase(oracleDb), resetDatabase(currentDb)]);

    const bulkInsertResult = await assertEquivalentStoreRun(
      "batch-count",
      async ({ store, n1, n2, n3 }) => {
        await store.edges.links.bulkInsert([
          { id: "i-3", from: n3, to: n1, props: { tag: "desc" } },
          { id: "i-1", from: n1, to: n1, props: { tag: "self" } },
          { id: "i-2", from: n2, to: n1, props: { tag: "dup" } },
        ]);
        return "inserted";
      },
    );
    expect(bulkInsertResult.status).toBe("ok");
  });

  it("matches main on mixed valid/invalid batches with missing from or to in first, middle, and last positions", async () => {
    const missingFrom = { kind: "Item" as const, id: "missing-from" as never };
    const missingTo = { kind: "Item" as const, id: "missing-to" as never };

    const cases = [
      {
        name: "missing from first",
        rows: (
          n1: { kind: "Item"; id: never },
          n2: { kind: "Item"; id: never },
          n3: { kind: "Item"; id: never },
        ) => [
          { id: "e1", from: missingFrom, to: n2, props: { tag: "bad" } },
          { id: "e2", from: n2, to: n1, props: { tag: "ok1" } },
          { id: "e3", from: n3, to: n1, props: { tag: "ok2" } },
        ],
      },
      {
        name: "missing to middle",
        rows: (
          n1: { kind: "Item"; id: never },
          n2: { kind: "Item"; id: never },
          n3: { kind: "Item"; id: never },
        ) => [
          { id: "e1", from: n2, to: n1, props: { tag: "ok1" } },
          { id: "e2", from: n1, to: missingTo, props: { tag: "bad" } },
          { id: "e3", from: n3, to: n2, props: { tag: "ok2" } },
        ],
      },
      {
        name: "missing from last",
        rows: (
          n1: { kind: "Item"; id: never },
          n2: { kind: "Item"; id: never },
          n3: { kind: "Item"; id: never },
        ) => [
          { id: "e1", from: n3, to: n1, props: { tag: "ok1" } },
          { id: "e2", from: n2, to: n2, props: { tag: "self" } },
          { id: "e3", from: missingFrom, to: n3, props: { tag: "bad" } },
        ],
      },
      {
        name: "missing to first",
        rows: (
          n1: { kind: "Item"; id: never },
          n2: { kind: "Item"; id: never },
        ) => [
          { id: "e1", from: n1, to: missingTo, props: { tag: "bad" } },
          { id: "e2", from: n2, to: n1, props: { tag: "ok1" } },
        ],
      },
      {
        name: "missing from and to on same row",
        rows: (
          n1: { kind: "Item"; id: never },
          n2: { kind: "Item"; id: never },
        ) => [
          { id: "e1", from: n2, to: n1, props: { tag: "ok1" } },
          { id: "e2", from: missingFrom, to: missingTo, props: { tag: "bad" } },
        ],
      },
      {
        name: "missing self-loop",
        rows: (
          n1: { kind: "Item"; id: never },
          n2: { kind: "Item"; id: never },
        ) => [
          { id: "e1", from: n2, to: n1, props: { tag: "ok1" } },
          {
            id: "e2",
            from: missingFrom,
            to: missingFrom,
            props: { tag: "bad-loop" },
          },
        ],
      },
    ] as const;

    for (const testCase of cases) {
      await Promise.all([resetDatabase(oracleDb), resetDatabase(currentDb)]);
      const createOutcome = await assertEquivalentStoreRun(
        "batch-returning",
        async ({ store, n1, n2, n3 }) =>
          store.edges.links.bulkCreate(
            testCase.rows(n1 as never, n2 as never, n3 as never),
          ),
      );
      expect({
        case: testCase.name,
        status: createOutcome.status,
        persisted: createOutcome.persisted,
      }).toEqual({ case: testCase.name, status: "error", persisted: [] });

      await Promise.all([resetDatabase(oracleDb), resetDatabase(currentDb)]);
      const insertOutcome = await assertEquivalentStoreRun(
        "batch-count",
        async ({ store, n1, n2, n3 }) => {
          await store.edges.links.bulkInsert(
            testCase.rows(n1 as never, n2 as never, n3 as never),
          );
        },
      );
      expect({
        case: testCase.name,
        status: insertOutcome.status,
        persisted: insertOutcome.persisted,
      }).toEqual({ case: testCase.name, status: "error", persisted: [] });
    }
  });

  it("matches main when a batch references a soft-deleted endpoint (from, to, or self-loop)", async () => {
    const positions = [
      (n1: never, n2: never, nDel: never) => [
        { id: "d1", from: nDel, to: n1, props: { tag: "del-from-first" } },
        { id: "d2", from: n2, to: n1, props: { tag: "ok" } },
      ],
      (n1: never, n2: never, nDel: never) => [
        { id: "d1", from: n2, to: n1, props: { tag: "ok1" } },
        { id: "d2", from: n1, to: nDel, props: { tag: "del-to-middle" } },
        { id: "d3", from: n1, to: n2, props: { tag: "ok2" } },
      ],
      (n1: never, n2: never, nDel: never) => [
        { id: "d1", from: n2, to: n1, props: { tag: "ok" } },
        { id: "d2", from: nDel, to: nDel, props: { tag: "del-loop-last" } },
      ],
    ] as const;

    for (const makeRows of positions) {
      await Promise.all([resetDatabase(oracleDb), resetDatabase(currentDb)]);
      const outcome = await assertEquivalentStoreRun(
        "batch-returning",
        async ({ store, n1, n2, nDel }) =>
          store.edges.links.bulkCreate(
            makeRows(n1 as never, n2 as never, nDel as never),
          ),
      );
      expect(outcome.status).toBe("error");
      expect(outcome.persisted).toEqual([]);
    }
  });

  it("matches main on unique/PK conflicts, bulkUpsertById ordering, and mixed PK-conflict + invalid-endpoint batches", async () => {
    // 1. bulkUpsertById returning order and update+insert mix
    const upsertOutcome = await assertEquivalentStoreRun(
      "batch-returning",
      async ({ store, n1, n2, n3 }) => {
        await store.edges.uniqueLinks.create(
          n1,
          n2,
          { tag: "initial" },
          { id: "u-live" },
        );
        const upserted = await store.edges.uniqueLinks.bulkUpsertById([
          { id: "u-new-z", from: n3, to: n1, props: { tag: "new-z" } },
          { id: "u-live", from: n1, to: n2, props: { tag: "updated" } },
          { id: "u-new-a", from: n2, to: n2, props: { tag: "new-loop" } },
        ]);
        return upserted.map((edge) => normalizeEdgeOutput(edge));
      },
    );
    const upsertOk = expectOk(upsertOutcome);
    expect(upsertOk.value.map((edge) => edge.id)).toEqual([
      "u-new-z",
      "u-live",
      "u-new-a",
    ]);

    await Promise.all([resetDatabase(oracleDb), resetDatabase(currentDb)]);

    // 2. bulkUpsertById mixed valid update + new insert + invalid endpoint rolls back completely
    const upsertInvalidOutcome = await assertEquivalentStoreRun(
      "batch-returning",
      async ({ store, n1, n2, n3 }) => {
        await store.edges.uniqueLinks.create(
          n1,
          n2,
          { tag: "initial" },
          { id: "u-live" },
        );
        return store.edges.uniqueLinks.bulkUpsertById([
          { id: "u-live", from: n1, to: n2, props: { tag: "updated" } },
          {
            id: "u-bad",
            from: n3,
            to: { kind: "Item", id: "missing-to" as never },
            props: { tag: "missing" },
          },
        ]);
      },
    );
    expect(upsertInvalidOutcome.status).toBe("error");
    expect(upsertInvalidOutcome.persisted).toHaveLength(1);
    expect(upsertInvalidOutcome.persisted[0]?.props).toEqual({
      tag: "initial",
    });

    await Promise.all([resetDatabase(oracleDb), resetDatabase(currentDb)]);

    // 3. Direct SQL: duplicate PK conflict and mixed valid-with-PK-conflict + invalid-endpoint batch.
    // Because valid_rows preserves per-row validity before UNION ALL sentinel,
    // both main and the rewrite hit the PK conflict identically.
    const timestamp = "2026-12-17T00:00:00.000Z";
    const schemaFence = { graphId: graph.id, expectedVersion: 1 } as const;
    const lock = NODE_ROW_LOCK_CLAUSES.postgres.edgeEndpoint;
    const mixedParams: readonly InsertEdgeParams[] = [
      {
        graphId: graph.id,
        id: "dup-edge",
        kind: "uniqueLinks",
        fromKind: "Item",
        fromId: "n3",
        toKind: "Item",
        toId: "n1",
        props: { tag: "collide" },
      },
      {
        graphId: graph.id,
        id: "missing-end",
        kind: "uniqueLinks",
        fromKind: "Item",
        fromId: "n1",
        toKind: "Item",
        toId: "missing-to",
        props: { tag: "missing" },
      },
    ];
    const mixedPkAndMissing = await assertEquivalentDirectSql(
      () =>
        buildMainOracleInsertEdgesBatchStatement(
          postgresTables,
          mixedParams,
          timestamp,
          schemaFence,
          sql`FOR SHARE`,
          lock,
          true,
        ),
      () =>
        buildInsertEdgesBatchReturningWithSchemaFence(
          postgresTables,
          "postgres",
          mixedParams,
          timestamp,
          schemaFence,
          sql`FOR SHARE`,
          lock,
        ),
      async (instance) => {
        const [store] = await createStoreWithSchema(
          graph,
          createPostgresBackend(instance.db, { vector: false }),
        );
        await store.edges.uniqueLinks.create(
          { kind: "Item", id: "n1" as never },
          { kind: "Item", id: "n2" as never },
          { tag: "existing" },
          { id: "dup-edge" },
        );
      },
    );
    const mixedPkError = expectError(mixedPkAndMissing);
    expect(mixedPkError.code).toBe("23505");
  });

  it("matches main on durable match-identity variants (bulkCreate conflict and bulkGetOrCreateByEndpoints)", async () => {
    // 1. Durable identity conflict in bulkCreate (same endpoints + match key)
    const conflictOutcome = await assertEquivalentStoreRun(
      "batch-returning",
      async ({ store, n1, n2 }) => {
        await store.edges.durableLinks.create(
          n1,
          n2,
          { tag: "same-tag" },
          { id: "dur-existing" },
        );
        return store.edges.durableLinks.bulkCreate([
          { id: "dur-new-1", from: n1, to: n2, props: { tag: "same-tag" } },
          { id: "dur-new-2", from: n2, to: n1, props: { tag: "other" } },
        ]);
      },
    );
    expect(conflictOutcome.status).toBe("error");

    await Promise.all([resetDatabase(oracleDb), resetDatabase(currentDb)]);

    // 1b. Durable identity conflict mixed with invalid endpoint in same batch
    const mixedDurableAndMissing = await assertEquivalentStoreRun(
      "batch-returning",
      async ({ store, n1, n2 }) => {
        await store.edges.durableLinks.create(
          n1,
          n2,
          { tag: "same-tag" },
          { id: "dur-existing" },
        );
        return store.edges.durableLinks.bulkCreate([
          { id: "dur-new-1", from: n1, to: n2, props: { tag: "same-tag" } },
          {
            id: "dur-bad",
            from: n1,
            to: { kind: "Item", id: "missing-to" as never },
            props: { tag: "missing" },
          },
        ]);
      },
    );
    expect(mixedDurableAndMissing.status).toBe("error");

    await Promise.all([resetDatabase(oracleDb), resetDatabase(currentDb)]);

    // 2. Durable convergence: mixed existing incumbent + new descending + self-loop, verifying return order
    const convergeOk = await assertEquivalentStoreRun(
      "atomic-converge",
      async ({ store, n1, n2, n3 }) => {
        const existing = await store.edges.durableLinks.create(
          n2,
          n1,
          { tag: "incumbent" },
          { id: "dur-incumbent" },
        );
        const results =
          await store.edges.durableLinks.bulkGetOrCreateByEndpoints(
            [
              { from: n3, to: n1, props: { tag: "fresh-z" } },
              { from: n2, to: n1, props: { tag: "incumbent" } },
              { from: n2, to: n2, props: { tag: "fresh-loop" } },
            ],
            { matchOn: ["tag"] },
          );
        return results.map((entry) => ({
          action: entry.action,
          id: entry.action === "found" ? entry.edge.id : undefined,
          matchedExisting: entry.edge.id === existing.id,
          fromId: entry.edge.fromId,
          toId: entry.edge.toId,
          tag: entry.edge.tag,
        }));
      },
      { normalizeGeneratedIds: ["dur-incumbent"] },
    );
    const convergeOkResult = expectOk(convergeOk);
    expect(convergeOkResult.value.map((entry) => entry.action)).toEqual([
      "created",
      "found",
      "created",
    ]);

    await Promise.all([resetDatabase(oracleDb), resetDatabase(currentDb)]);

    // 3. Durable convergence with missing endpoint in middle position
    const convergeMissing = await assertEquivalentStoreRun(
      "atomic-converge",
      async ({ store, n1, n2, n3 }) =>
        store.edges.durableLinks.bulkGetOrCreateByEndpoints(
          [
            { from: n3, to: n1, props: { tag: "ok-first" } },
            {
              from: n1,
              to: { kind: "Item", id: "missing-to" as never },
              props: { tag: "bad-middle" },
            },
            { from: n2, to: n1, props: { tag: "ok-last" } },
          ],
          { matchOn: ["tag"] },
        ),
    );
    expect(convergeMissing.status).toBe("error");
    expect(convergeMissing.persisted).toEqual([]);

    await Promise.all([resetDatabase(oracleDb), resetDatabase(currentDb)]);

    // 4. Durable convergence with deleted endpoint (no incumbent -> EndpointNotFoundError)
    const convergeDeleted = await assertEquivalentStoreRun(
      "atomic-converge",
      async ({ store, n1, n2, nDel }) =>
        store.edges.durableLinks.bulkGetOrCreateByEndpoints(
          [
            { from: nDel, to: n1, props: { tag: "bad-deleted" } },
            { from: n2, to: n1, props: { tag: "ok" } },
          ],
          { matchOn: ["tag"] },
        ),
    );
    expect(convergeDeleted.status).toBe("error");
    expect(convergeDeleted.persisted).toEqual([]);
  });

  it("matches main on cardinality-one variants (valid, conflicting, and mixed invalid endpoint)", async () => {
    // 1. Valid distinct-source batch in descending order
    const validOne = await assertEquivalentStoreRun(
      "batch-returning",
      async ({ store, n1, n2, n3 }) => {
        const created = await store.edges.oneLinks.bulkCreate([
          { id: "c-3", from: n3, to: n1, props: { tag: "three" } },
          { id: "c-2", from: n2, to: n1, props: { tag: "two" } },
          { id: "c-1", from: n1, to: n1, props: { tag: "loop" } },
        ]);
        return created.map((edge) => normalizeEdgeOutput(edge));
      },
    );
    const validOneOk = expectOk(validOne);
    expect(validOneOk.value.map((edge) => edge.id)).toEqual([
      "c-3",
      "c-2",
      "c-1",
    ]);

    await Promise.all([resetDatabase(oracleDb), resetDatabase(currentDb)]);

    // 2. Conflict against an existing cardinality-one edge
    const conflictOne = await assertEquivalentStoreRun(
      "batch-returning",
      async ({ store, n1, n2, n3 }) => {
        await store.edges.oneLinks.create(
          n2,
          n1,
          { tag: "first" },
          { id: "c-existing" },
        );
        return store.edges.oneLinks.bulkCreate([
          { id: "c-new-ok", from: n3, to: n1, props: { tag: "ok" } },
          { id: "c-conflict", from: n2, to: n3, props: { tag: "clash" } },
        ]);
      },
    );
    expect(conflictOne.status).toBe("error");

    await Promise.all([resetDatabase(oracleDb), resetDatabase(currentDb)]);

    // 3. Cardinality-one mixed valid + missing endpoint (verifies claims roll back too)
    const missingOne = await assertEquivalentStoreRun(
      "batch-returning",
      async ({ store, n1, n2, n3 }) =>
        store.edges.oneLinks.bulkCreate([
          { id: "c-ok", from: n3, to: n1, props: { tag: "ok" } },
          {
            id: "c-bad",
            from: n2,
            to: { kind: "Item", id: "missing-to" as never },
            props: { tag: "missing" },
          },
        ]),
    );
    expect(missingOne.status).toBe("error");
    expect(missingOne.persisted).toEqual([]);
  });

  it("matches main at the raw SQL builder level on RETURNING order, stale schema fence, and missing/deleted endpoints", async () => {
    const timestamp = "2026-12-17T00:00:00.000Z";
    const schemaFence = { graphId: graph.id, expectedVersion: 1 } as const;
    const lock = NODE_ROW_LOCK_CLAUSES.postgres.edgeEndpoint;

    const batchParams: readonly InsertEdgeParams[] = [
      {
        graphId: graph.id,
        id: "raw-3",
        kind: "links",
        fromKind: "Item",
        fromId: "n3",
        toKind: "Item",
        toId: "n1",
        props: { tag: "first-in" },
      },
      {
        graphId: graph.id,
        id: "raw-1",
        kind: "links",
        fromKind: "Item",
        fromId: "n2",
        toKind: "Item",
        toId: "n2",
        props: { tag: "self-loop" },
      },
      {
        graphId: graph.id,
        id: "raw-2",
        kind: "links",
        fromKind: "Item",
        fromId: "n3",
        toKind: "Item",
        toId: "n2",
        props: { tag: "dup-endpoint" },
      },
    ];

    // 1. Direct RETURNING * order and rows
    const rawReturning = await assertEquivalentDirectSql(
      () =>
        buildMainOracleInsertEdgesBatchStatement(
          postgresTables,
          batchParams,
          timestamp,
          schemaFence,
          sql`FOR SHARE`,
          lock,
          true,
        ),
      () =>
        buildInsertEdgesBatchReturningWithSchemaFence(
          postgresTables,
          "postgres",
          batchParams,
          timestamp,
          schemaFence,
          sql`FOR SHARE`,
          lock,
        ),
    );
    const rawReturningOk = expectOk(rawReturning);
    expect(rawReturningOk.value.map((row) => row["id"])).toEqual([
      "raw-3",
      "raw-1",
      "raw-2",
    ]);

    await Promise.all([resetDatabase(oracleDb), resetDatabase(currentDb)]);

    // 2. Direct stale schema fence -> 0 rows inserted, 0 returned
    const rawStale = await assertEquivalentDirectSql(
      () =>
        buildMainOracleInsertEdgesBatchStatement(
          postgresTables,
          batchParams,
          timestamp,
          { graphId: graph.id, expectedVersion: 99 },
          sql`FOR SHARE`,
          lock,
          false,
        ),
      () =>
        buildInsertEdgesBatchWithSchemaFence(
          postgresTables,
          "postgres",
          batchParams,
          timestamp,
          { graphId: graph.id, expectedVersion: 99 },
          sql`FOR SHARE`,
          lock,
        ),
    );
    const rawStaleOk = expectOk(rawStale);
    expect(rawStaleOk.value).toEqual([]);
    expect(rawStaleOk.persisted).toEqual([]);

    await Promise.all([resetDatabase(oracleDb), resetDatabase(currentDb)]);

    // 3. Direct buildAtomicConvergeEdges RETURNING * order (existing incumbent + fresh descending)
    const convergeEntries = [
      {
        params: {
          graphId: graph.id,
          id: "conv-z",
          kind: "durableLinks",
          fromKind: "Item",
          fromId: "n3",
          toKind: "Item",
          toId: "n1",
          props: { tag: "fresh-z" },
          matchIdentity: { name: "tag", key: JSON.stringify(["fresh-z"]) },
        },
        match: {
          kind: "durable" as const,
          identity: { name: "tag", key: JSON.stringify(["fresh-z"]) },
        },
      },
      {
        params: {
          graphId: graph.id,
          id: "conv-a",
          kind: "durableLinks",
          fromKind: "Item",
          fromId: "n2",
          toKind: "Item",
          toId: "n2",
          props: { tag: "fresh-loop" },
          matchIdentity: { name: "tag", key: JSON.stringify(["fresh-loop"]) },
        },
        match: {
          kind: "durable" as const,
          identity: { name: "tag", key: JSON.stringify(["fresh-loop"]) },
        },
      },
    ] as const;

    const rawConverge = await assertEquivalentDirectSql(
      () =>
        buildMainOracleAtomicConvergeEdges(
          postgresTables,
          {
            entries: convergeEntries,
            timestamp,
            schemaFence,
            schemaLockClause: sql`FOR SHARE`,
          },
          lock,
        ),
      () =>
        buildAtomicConvergeEdges(
          postgresTables,
          "postgres",
          {
            entries: convergeEntries,
            timestamp,
            schemaFence,
            schemaLockClause: sql`FOR SHARE`,
          },
          lock,
        ),
    );
    const rawConvergeOk = expectOk(rawConverge);
    expect(rawConvergeOk.value.map((row) => row["id"])).toEqual([
      "conv-z",
      "conv-a",
    ]);
  });

  it("matches main at the raw SQL converge level on sentinel row choice when multiple rows are invalid", async () => {
    const timestamp = "2026-12-17T00:00:00.000Z";
    const schemaFence = { graphId: graph.id, expectedVersion: 1 } as const;
    const lock = NODE_ROW_LOCK_CLAUSES.postgres.edgeEndpoint;
    const makeConvergeEntry = (
      id: string,
      fromId: string,
      toId: string,
      tag: string,
    ) => {
      const matchIdentity = {
        name: "tag",
        key: JSON.stringify([tag]),
      };
      return {
        params: {
          graphId: graph.id,
          id,
          kind: "durableLinks",
          fromKind: "Item",
          fromId,
          toKind: "Item",
          toId,
          props: { tag },
          matchIdentity,
        },
        match: {
          kind: "durable" as const,
          identity: matchIdentity,
        },
      };
    };

    const multiInvalidEntries = [
      makeConvergeEntry("c0", "n1", "n2", "c0-ok"),
      makeConvergeEntry("c1", "n1", "missing-1", "c1-bad"),
      makeConvergeEntry("c2", "n2", "n1", "c2-ok"),
      makeConvergeEntry("c3", "n4", "n1", "c3-bad"),
      makeConvergeEntry("c4", "n1", "missing-4", "c4-bad"),
      makeConvergeEntry("c5", "missing-5", "n2", "c5-bad"),
      makeConvergeEntry("c6", "n2", "n2", "c6-ok"),
      makeConvergeEntry("c7", "n4", "n2", "c7-bad"),
    ] as const;

    const multiInvalidOutcome = await assertEquivalentDirectSql(
      () =>
        buildMainOracleAtomicConvergeEdges(
          postgresTables,
          {
            entries: multiInvalidEntries,
            timestamp,
            schemaFence,
            schemaLockClause: sql`FOR SHARE`,
          },
          lock,
        ),
      () =>
        buildAtomicConvergeEdges(
          postgresTables,
          "postgres",
          {
            entries: multiInvalidEntries,
            timestamp,
            schemaFence,
            schemaLockClause: sql`FOR SHARE`,
          },
          lock,
        ),
    );
    const multiInvalidError = expectError(multiInvalidOutcome);
    expect(multiInvalidError.code).toBe("23502");
    expect(
      (multiInvalidError.details as Readonly<{ detail?: string }>).detail,
    ).toContain('"c1-bad"');
    expect(multiInvalidError.persisted).toEqual([]);
  });

  it("matches main at the raw SQL converge level when a live identity owner has a deleted or missing requested endpoint", async () => {
    const timestamp = "2026-12-17T00:00:00.000Z";
    const schemaFence = { graphId: graph.id, expectedVersion: 1 } as const;
    const lock = NODE_ROW_LOCK_CLAUSES.postgres.edgeEndpoint;

    for (const [label, toId] of [
      ["deleted-endpoint", "n4"],
      ["missing-endpoint", "missing-to"],
    ] as const) {
      await Promise.all([resetDatabase(oracleDb), resetDatabase(currentDb)]);

      let incumbentIdentity: Readonly<{ name: string; key: string }> = {
        name: "tag",
        key: "",
      };
      const seedIncumbent = async (instance: LocalPgliteBackendResult) => {
        const [store] = await createStoreWithSchema(
          graph,
          createPostgresBackend(instance.db, { vector: false }),
        );
        await store.edges.durableLinks.create(
          { kind: "Item", id: "n1" as never },
          { kind: "Item", id: "n2" as never },
          { tag: `incumbent-${label}` },
          { id: `edge-incumbent-${label}` },
        );
        const rows = await instance.client.query<{
          match_identity_name: string;
          match_identity_key: string;
        }>(
          `SELECT match_identity_name, match_identity_key
             FROM ${getTableName(postgresTables.edges)}
            WHERE id = $1`,
          [`edge-incumbent-${label}`],
        );
        const row = rows.rows[0];
        if (row === undefined) {
          throw new Error("Expected seeded incumbent edge row");
        }
        incumbentIdentity = {
          name: row.match_identity_name,
          key: row.match_identity_key,
        };
      };

      const makeOwnerEntry = () => ({
        params: {
          graphId: graph.id,
          id: `conv-owner-${label}`,
          kind: "durableLinks",
          fromKind: "Item",
          fromId: "n1",
          toKind: "Item",
          toId,
          props: { tag: `incumbent-${label}` },
          matchIdentity: incumbentIdentity,
        },
        match: {
          kind: "durable" as const,
          identity: incumbentIdentity,
        },
      });

      const ownerInvalidOutcome = await assertEquivalentDirectSql(
        () =>
          buildMainOracleAtomicConvergeEdges(
            postgresTables,
            {
              entries: [makeOwnerEntry()],
              timestamp,
              schemaFence,
              schemaLockClause: sql`FOR SHARE`,
            },
            lock,
          ),
        () =>
          buildAtomicConvergeEdges(
            postgresTables,
            "postgres",
            {
              entries: [makeOwnerEntry()],
              timestamp,
              schemaFence,
              schemaLockClause: sql`FOR SHARE`,
            },
            lock,
          ),
        seedIncumbent,
      );
      const ownerInvalidError = expectError(ownerInvalidOutcome);
      expect(ownerInvalidError.code).toBe("23502");
      expect(
        (ownerInvalidError.details as Readonly<{ detail?: string }>).detail,
      ).toContain(`"incumbent-${label}"`);
    }
  });
});
