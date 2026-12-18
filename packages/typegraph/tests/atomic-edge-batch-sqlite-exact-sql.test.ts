/**
 * Byte-identical SQL regression guard for SQLite/libsql edge-batch builders.
 *
 * Compiles a frozen verbatim copy of `origin/main`'s pre-rewrite SQLite
 * templates (`bd5e677e`) alongside the current production builders
 * (`buildInsertEdgesBatchWithSchemaFence`,
 * `buildInsertEdgesBatchReturningWithSchemaFence`, and
 * `buildAtomicConvergeEdges`) through `SQLiteSyncDialect` and asserts exact
 * `sql` string equality (including all whitespace and newlines) and equal
 * parameter arrays.
 */
import { type SQL, sql } from "drizzle-orm";
import { SQLiteSyncDialect } from "drizzle-orm/sqlite-core";
import fc from "fast-check";
import { describe, expect, it } from "vitest";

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
import { tables as sqliteTables } from "../src/backend/drizzle/schema/sqlite";
import type {
  InsertEdgeParams,
  SchemaWriteFenceParams,
} from "../src/backend/types";
import { CompilerInvariantError } from "../src/errors";
import { resolveStampedValidityLowerBound } from "../src/utils/date";

const LIVE_ENDPOINT_ALIASES = ["from_node", "to_node"] as const;
const IDENTITY_OWNER_ALIAS = "identity_owner";

/** Frozen verbatim copy of `origin/main` (`bd5e677e`) `buildInsertEdgesBatchWithSchemaFenceStatement`. */
function buildMainOracleSqliteInsertEdgesBatchStatement(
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

/** Frozen verbatim copy of `origin/main` (`bd5e677e`) `buildAtomicConvergeEdges`. */
function buildMainOracleSqliteAtomicConvergeEdges(
  tables: Tables,
  input: AtomicConvergeEdgesParams,
  endpointLock: RowLockClause,
): SQL {
  const { edges, nodes, schemaVersions } = tables;
  const { entries, timestamp, schemaFence, schemaLockClause } = input;
  if (
    entries.length === 0 ||
    entries.some((entry) => entry.match.kind !== "durable")
  ) {
    throw new CompilerInvariantError(
      "Atomic edge convergence requires at least one durable identity.",
    );
  }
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
      ${endpointLock(LIVE_ENDPOINT_ALIASES)}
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
      ${endpointLock([IDENTITY_OWNER_ALIAS])}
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

function compileSqlite(query: SQL) {
  return new SQLiteSyncDialect().sqlToQuery(query);
}

const TIMESTAMP = "2026-12-17T00:00:00.000Z";
const SCHEMA_FENCE: SchemaWriteFenceParams = {
  graphId: "graph-main",
  expectedVersion: 3,
};
const SQLITE_ENDPOINT_LOCK = NODE_ROW_LOCK_CLAUSES.sqlite.edgeEndpoint;

const PLAIN_BATCH: readonly InsertEdgeParams[] = [
  {
    graphId: "graph-main",
    id: "edge-2",
    kind: "links",
    fromKind: "Item",
    fromId: "n3",
    toKind: "Item",
    toId: "n1",
    props: { tag: "desc" },
  },
  {
    graphId: "graph-main",
    id: "edge-1",
    kind: "links",
    fromKind: "Item",
    fromId: "n2",
    toKind: "Item",
    toId: "n2",
    props: { tag: "self" },
    validFrom: "2026-01-01T00:00:00.000Z",
    validTo: "2027-01-01T00:00:00.000Z",
  },
];

const DURABLE_BATCH: readonly InsertEdgeParams[] = PLAIN_BATCH.map(
  (row, index) => ({
    ...row,
    matchIdentity: {
      name: "tag",
      key: JSON.stringify([`k-${index}`]),
    },
  }),
);

describe("SQLite/libsql edge-batch SQL exact byte-identity against origin/main", () => {
  it("matches origin/main exact SQL text and params for count (plain and durable)", () => {
    for (const batch of [PLAIN_BATCH, DURABLE_BATCH]) {
      const expected = compileSqlite(
        buildMainOracleSqliteInsertEdgesBatchStatement(
          sqliteTables,
          batch,
          TIMESTAMP,
          SCHEMA_FENCE,
          sql.empty(),
          SQLITE_ENDPOINT_LOCK,
          false,
        ),
      );
      const actual = compileSqlite(
        buildInsertEdgesBatchWithSchemaFence(
          sqliteTables,
          "sqlite",
          batch,
          TIMESTAMP,
          SCHEMA_FENCE,
          sql.empty(),
          SQLITE_ENDPOINT_LOCK,
        ),
      );

      expect(actual.sql).toBe(expected.sql);
      expect(actual.params).toEqual(expected.params);
    }
  });

  it("matches origin/main exact SQL text and params for returning (plain and durable)", () => {
    for (const batch of [PLAIN_BATCH, DURABLE_BATCH]) {
      const expected = compileSqlite(
        buildMainOracleSqliteInsertEdgesBatchStatement(
          sqliteTables,
          batch,
          TIMESTAMP,
          SCHEMA_FENCE,
          sql.empty(),
          SQLITE_ENDPOINT_LOCK,
          true,
        ),
      );
      const actual = compileSqlite(
        buildInsertEdgesBatchReturningWithSchemaFence(
          sqliteTables,
          "sqlite",
          batch,
          TIMESTAMP,
          SCHEMA_FENCE,
          sql.empty(),
          SQLITE_ENDPOINT_LOCK,
        ),
      );

      expect(actual.sql).toBe(expected.sql);
      expect(actual.params).toEqual(expected.params);
    }
  });

  it("matches origin/main exact SQL text and params for durable converge", () => {
    const convergeInput: AtomicConvergeEdgesParams = {
      entries: DURABLE_BATCH.map((row) => {
        if (row.matchIdentity === undefined) {
          throw new Error("Expected durable batch row");
        }
        return {
          params: row,
          match: {
            kind: "durable" as const,
            identity: row.matchIdentity,
          },
        };
      }),
      timestamp: TIMESTAMP,
      schemaFence: SCHEMA_FENCE,
      schemaLockClause: sql.empty(),
    };

    const expected = compileSqlite(
      buildMainOracleSqliteAtomicConvergeEdges(
        sqliteTables,
        convergeInput,
        SQLITE_ENDPOINT_LOCK,
      ),
    );
    const actual = compileSqlite(
      buildAtomicConvergeEdges(
        sqliteTables,
        "sqlite",
        convergeInput,
        SQLITE_ENDPOINT_LOCK,
      ),
    );

    expect(actual.sql).toBe(expected.sql);
    expect(actual.params).toEqual(expected.params);
  });

  it("matches origin/main exact SQL text and params across generated batches (count, returning, converge; plain and durable)", () => {
    const idArb = fc.constantFrom(
      "a",
      "b",
      "c",
      "n-001",
      "n-\uE000",
      "n-\u{1F600}",
    );
    const kindArb = fc.constantFrom("Alpha", "Beta", "Item");
    const graphIdArb = fc.constantFrom("graph-main", "graph-other");
    const optDateArb = fc.option(
      fc.constantFrom("2025-01-01T00:00:00.000Z", "2028-01-01T00:00:00.000Z"),
      { nil: undefined },
    );
    const rowArb = fc.record({
      graphId: graphIdArb,
      id: idArb,
      kind: kindArb,
      fromKind: kindArb,
      fromId: idArb,
      toKind: kindArb,
      toId: idArb,
      tag: idArb,
      validFrom: optDateArb,
      validTo: optDateArb,
    });

    fc.assert(
      fc.property(
        fc.constantFrom<"count" | "returning" | "converge">(
          "count",
          "returning",
          "converge",
        ),
        fc.boolean(),
        fc.integer({ min: 1, max: 5 }),
        fc.array(rowArb, { minLength: 1, maxLength: 6 }),
        (mode, durableFlag, expectedVersion, rawRows) => {
          const isDurable = mode === "converge" ? true : durableFlag;
          const fence: SchemaWriteFenceParams = {
            graphId: "graph-main",
            expectedVersion,
          };
          const rows: InsertEdgeParams[] = rawRows.map((row, index) => ({
            graphId: row.graphId,
            id: `${row.id}-${index}`,
            kind: row.kind,
            fromKind: row.fromKind,
            fromId: row.fromId,
            toKind: row.toKind,
            toId: row.toId,
            props: { tag: row.tag },
            ...(row.validFrom === undefined ?
              {}
            : { validFrom: row.validFrom }),
            ...(row.validTo === undefined ? {} : { validTo: row.validTo }),
            ...(isDurable ?
              {
                matchIdentity: {
                  name: "tag",
                  key: JSON.stringify([row.tag, index]),
                },
              }
            : {}),
          }));

          const { expected, actual } =
            mode === "converge" ?
              (() => {
                const convergeInput: AtomicConvergeEdgesParams = {
                  entries: rows.map((row) => {
                    if (row.matchIdentity === undefined) {
                      throw new Error("Expected durable row");
                    }
                    return {
                      params: row,
                      match: {
                        kind: "durable" as const,
                        identity: row.matchIdentity,
                      },
                    };
                  }),
                  timestamp: TIMESTAMP,
                  schemaFence: fence,
                  schemaLockClause: sql.empty(),
                };
                return {
                  expected: compileSqlite(
                    buildMainOracleSqliteAtomicConvergeEdges(
                      sqliteTables,
                      convergeInput,
                      SQLITE_ENDPOINT_LOCK,
                    ),
                  ),
                  actual: compileSqlite(
                    buildAtomicConvergeEdges(
                      sqliteTables,
                      "sqlite",
                      convergeInput,
                      SQLITE_ENDPOINT_LOCK,
                    ),
                  ),
                };
              })()
            : (() => {
                const returning = mode === "returning";
                return {
                  expected: compileSqlite(
                    buildMainOracleSqliteInsertEdgesBatchStatement(
                      sqliteTables,
                      rows,
                      TIMESTAMP,
                      fence,
                      sql.empty(),
                      SQLITE_ENDPOINT_LOCK,
                      returning,
                    ),
                  ),
                  actual: compileSqlite(
                    returning ?
                      buildInsertEdgesBatchReturningWithSchemaFence(
                        sqliteTables,
                        "sqlite",
                        rows,
                        TIMESTAMP,
                        fence,
                        sql.empty(),
                        SQLITE_ENDPOINT_LOCK,
                      )
                    : buildInsertEdgesBatchWithSchemaFence(
                        sqliteTables,
                        "sqlite",
                        rows,
                        TIMESTAMP,
                        fence,
                        sql.empty(),
                        SQLITE_ENDPOINT_LOCK,
                      ),
                  ),
                };
              })();

          expect(actual.sql).toBe(expected.sql);
          expect(actual.params).toEqual(expected.params);
        },
      ),
      { numRuns: 150 },
    );
  });
});
