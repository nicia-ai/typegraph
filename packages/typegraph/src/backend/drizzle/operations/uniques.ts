import { getTableName, type SQL, sql } from "drizzle-orm";

import {
  type ClaimOwnerColumnNames,
  claimOwnerMatchesSql,
} from "../../../store/claims/axis";
import {
  statementFormsOf,
  type StatementTarget,
} from "../../capabilities/statement-forms";
import type {
  CheckUniqueBatchParams,
  CheckUniqueParams,
  DeleteUniqueParams,
  FindUniqueHoldersParams,
  HardDeleteUniquesByConstraintsParams,
  HardDeleteUniquesByNodeIdsParams,
  InsertUniqueParams,
  OwnerClaimKeysParams,
  ReleaseUniquesByOwnerParams,
  SqlDialect,
} from "../../types";
import {
  type BoundIds,
  existingColumn as existingColumnFor,
  givenRowsQuery,
  isOneOfIds,
  quotedColumn,
  type Tables,
} from "./shared";
import { type Bindable } from "./statement-templates";

type InsertUniqueDialectBuilder = (
  tables: Tables,
  params: Bindable<InsertUniqueParams>,
) => SQL;

/** Adapts Drizzle's generic SQL tag to the representation-neutral claim owner. */
function drizzleSqlTag(
  strings: TemplateStringsArray,
  ...expressions: readonly SQL[]
): SQL {
  return sql(strings, ...expressions);
}

/**
 * The owner columns of the uniques relation, by physical column name — the
 * one owner {@link claimOwnerMatchesSql} is handed instead of a re-spelled
 * qualification decision.
 */
function ownerColumnNames(uniques: Tables["uniques"]): ClaimOwnerColumnNames {
  return {
    nodeId: uniques.nodeId.name,
    concreteKind: uniques.concreteKind.name,
  };
}

/**
 * The proposed row's owner columns, as bound values — the single-row builders'
 * rendering of the `proposed` side of {@link claimOwnerMatchesSql}.
 */
function boundOwnerColumn(
  uniques: Tables["uniques"],
  params: Bindable<InsertUniqueParams>,
): (columnName: string) => SQL {
  return (columnName) =>
    columnName === uniques.nodeId.name ?
      sql`${params.nodeId}`
    : sql`${params.concreteKind}`;
}

/**
 * The batch builder's rendering of the `proposed` side of
 * {@link claimOwnerMatchesSql}: the row `ON CONFLICT DO UPDATE` is about to
 * write, read back off `excluded`.
 */
function excludedColumnByName(columnName: string): SQL {
  return sql`excluded.${quotedColumn({ name: columnName })}`;
}

function excludedColumn(column: Readonly<{ name: string }>): SQL {
  return excludedColumnByName(column.name);
}

/**
 * Builds an INSERT query for a uniqueness claim (SQLite).
 *
 * Uses ON CONFLICT with a conditional update that only succeeds if:
 * 1. The existing claim belongs to the same node — the OWNER PAIR
 *    `(concrete_kind, node_id)`, because ids are unique only per kind — OR
 * 2. The existing claim is soft-deleted (can be reused)
 *
 * If a different live node holds this key, the conflict handler leaves the
 * row unchanged, and RETURNING shows the conflicting owner.
 */
function buildInsertUniqueSqlite(
  tables: Tables,
  params: Bindable<InsertUniqueParams>,
): SQL {
  const { uniques } = tables;

  const columns = sql.raw(
    `"${uniques.graphId.name}", "${uniques.nodeKind.name}", "${uniques.constraintName.name}", "${uniques.key.name}", "${uniques.nodeId.name}", "${uniques.concreteKind.name}", "${uniques.deletedAt.name}"`,
  );
  const conflictColumns = sql.raw(
    `"${uniques.graphId.name}", "${uniques.nodeKind.name}", "${uniques.constraintName.name}", "${uniques.key.name}"`,
  );

  const tableName = getTableName(uniques);
  const existingColumnByName = (columnName: string): SQL =>
    existingColumnFor("sqlite", tableName, columnName);
  const existingColumn = (column: Readonly<{ name: string }>) =>
    existingColumnByName(column.name);

  const ownerMatches = claimOwnerMatchesSql(
    drizzleSqlTag,
    (columnName) => existingColumnByName(columnName),
    boundOwnerColumn(uniques, params),
    ownerColumnNames(uniques),
  );

  return sql`
    INSERT INTO ${uniques} (${columns})
    VALUES (
      ${params.graphId}, ${params.nodeKind}, ${params.constraintName},
      ${params.key}, ${params.nodeId}, ${params.concreteKind}, ${sql.raw("NULL")}
    )
    ON CONFLICT (${conflictColumns})
    DO UPDATE SET
      ${quotedColumn(uniques.nodeId)} = CASE
        WHEN ${ownerMatches} THEN ${params.nodeId}
        WHEN ${existingColumn(uniques.deletedAt)} IS NOT NULL THEN ${params.nodeId}
        ELSE ${existingColumn(uniques.nodeId)}
      END,
      ${quotedColumn(uniques.concreteKind)} = CASE
        WHEN ${ownerMatches} THEN ${params.concreteKind}
        WHEN ${existingColumn(uniques.deletedAt)} IS NOT NULL THEN ${params.concreteKind}
        ELSE ${existingColumn(uniques.concreteKind)}
      END,
      ${quotedColumn(uniques.deletedAt)} = CASE
        WHEN ${ownerMatches} THEN NULL
        WHEN ${existingColumn(uniques.deletedAt)} IS NOT NULL THEN NULL
        ELSE ${existingColumn(uniques.deletedAt)}
      END
    RETURNING
      ${quotedColumn(uniques.nodeId)} as node_id,
      ${quotedColumn(uniques.concreteKind)} as concrete_kind
  `;
}

/**
 * Builds an INSERT query for a uniqueness claim (PostgreSQL).
 *
 * Uses ON CONFLICT with a conditional update that only succeeds if:
 * 1. The existing claim belongs to the same node — the OWNER PAIR
 *    `(concrete_kind, node_id)`, because ids are unique only per kind — OR
 * 2. The existing claim is soft-deleted (can be reused)
 *
 * If a different live node holds this key, the conflict handler leaves the
 * row unchanged, and RETURNING shows the conflicting owner.
 */
function buildInsertUniquePostgres(
  tables: Tables,
  params: Bindable<InsertUniqueParams>,
): SQL {
  const { uniques } = tables;

  const columns = sql.raw(
    `"${uniques.graphId.name}", "${uniques.nodeKind.name}", "${uniques.constraintName.name}", "${uniques.key.name}", "${uniques.nodeId.name}", "${uniques.concreteKind.name}", "${uniques.deletedAt.name}"`,
  );
  const conflictColumns = sql.raw(
    `"${uniques.graphId.name}", "${uniques.nodeKind.name}", "${uniques.constraintName.name}", "${uniques.key.name}"`,
  );

  const tableName = getTableName(uniques);
  const existingColumnByName = (columnName: string): SQL =>
    existingColumnFor("postgres", tableName, columnName);
  const existingColumn = (column: Readonly<{ name: string }>) =>
    existingColumnByName(column.name);

  const ownerMatches = claimOwnerMatchesSql(
    drizzleSqlTag,
    (columnName) => existingColumnByName(columnName),
    boundOwnerColumn(uniques, params),
    ownerColumnNames(uniques),
  );

  return sql`
    INSERT INTO ${uniques} (${columns})
    VALUES (
      ${params.graphId}, ${params.nodeKind}, ${params.constraintName},
      ${params.key}, ${params.nodeId}, ${params.concreteKind}, ${sql.raw("NULL")}
    )
    ON CONFLICT (${conflictColumns})
    DO UPDATE SET
      ${quotedColumn(uniques.nodeId)} = CASE
        WHEN ${ownerMatches} THEN ${params.nodeId}
        WHEN ${existingColumn(uniques.deletedAt)} IS NOT NULL THEN ${params.nodeId}
        ELSE ${existingColumn(uniques.nodeId)}
      END,
      ${quotedColumn(uniques.concreteKind)} = CASE
        WHEN ${ownerMatches} THEN ${params.concreteKind}
        WHEN ${existingColumn(uniques.deletedAt)} IS NOT NULL THEN ${params.concreteKind}
        ELSE ${existingColumn(uniques.concreteKind)}
      END,
      ${quotedColumn(uniques.deletedAt)} = CASE
        WHEN ${ownerMatches} THEN NULL
        WHEN ${existingColumn(uniques.deletedAt)} IS NOT NULL THEN NULL
        ELSE ${existingColumn(uniques.deletedAt)}
      END
    RETURNING
      ${quotedColumn(uniques.nodeId)} as node_id,
      ${quotedColumn(uniques.concreteKind)} as concrete_kind
  `;
}

const UNIQUE_INSERT_BUILDERS: Record<SqlDialect, InsertUniqueDialectBuilder> = {
  postgres: buildInsertUniquePostgres,
  sqlite: buildInsertUniqueSqlite,
};

/**
 * Builds an INSERT query for a uniqueness entry.
 * Returns the node_id that now holds the key (may differ from input if conflict).
 */
export function buildInsertUnique(
  tables: Tables,
  dialect: SqlDialect,
  params: Bindable<InsertUniqueParams>,
): SQL {
  const builder = UNIQUE_INSERT_BUILDERS[dialect];
  return builder(tables, params);
}

/**
 * Builds a multi-row INSERT for uniqueness claims with the same conflict
 * semantics as {@link buildInsertUnique}, expressed against `excluded`
 * (the proposed row) instead of per-statement bound values. RETURNING
 * exposes `(node_kind, constraint_name, key, node_id, concrete_kind)` for
 * every row — ON CONFLICT DO UPDATE returns updated rows too — so the caller
 * can attribute each entry's final OWNER PAIR and raise a uniqueness error for
 * the ones a different live node holds. `concrete_kind` is load-bearing in that
 * list: without it two batch rows sharing an id under different kinds would
 * both read their own `node_id` back and both be accepted.
 *
 * Callers must not pass two entries with the same conflict target
 * (`node_kind`, `constraint_name`, `key`): a multi-row upsert cannot
 * affect one row twice.
 */
export function buildInsertUniqueBatch(
  tables: Tables,
  target: StatementTarget,
  entries: readonly InsertUniqueParams[],
): SQL {
  const { dialect } = statementFormsOf(target);
  const { uniques } = tables;

  const columns = sql.raw(
    `"${uniques.graphId.name}", "${uniques.nodeKind.name}", "${uniques.constraintName.name}", "${uniques.key.name}", "${uniques.nodeId.name}", "${uniques.concreteKind.name}", "${uniques.deletedAt.name}"`,
  );
  const conflictColumns = sql.raw(
    `"${uniques.graphId.name}", "${uniques.nodeKind.name}", "${uniques.constraintName.name}", "${uniques.key.name}"`,
  );

  const tableName = getTableName(uniques);
  const existingColumnByName = (columnName: string): SQL =>
    existingColumnFor(dialect, tableName, columnName);

  const existingColumn = (column: Readonly<{ name: string }>) =>
    existingColumnByName(column.name);

  const ownerMatches = claimOwnerMatchesSql(
    drizzleSqlTag,
    (columnName) => existingColumnByName(columnName),
    excludedColumnByName,
    ownerColumnNames(uniques),
  );

  const given = givenRowsQuery(
    {
      table: uniques,
      columns: [
        uniques.graphId,
        uniques.nodeKind,
        uniques.constraintName,
        uniques.key,
        uniques.nodeId,
        uniques.concreteKind,
        uniques.deletedAt,
      ],
      rows: () =>
        entries.map((params) => [
          params.graphId,
          params.nodeKind,
          params.constraintName,
          params.key,
          params.nodeId,
          params.concreteKind,
          undefined,
        ]),
    },
    target,
  );
  const rows =
    given ??
    sql`VALUES ${sql.join(
      entries.map(
        (params) =>
          sql`(${params.graphId}, ${params.nodeKind}, ${params.constraintName}, ${params.key}, ${params.nodeId}, ${params.concreteKind}, ${sql.raw("NULL")})`,
      ),
      sql`, `,
    )}`;

  return sql`
    INSERT INTO ${uniques} (${columns})
    ${rows}
    ON CONFLICT (${conflictColumns})
    DO UPDATE SET
      ${quotedColumn(uniques.nodeId)} = CASE
        WHEN ${ownerMatches} THEN ${excludedColumn(uniques.nodeId)}
        WHEN ${existingColumn(uniques.deletedAt)} IS NOT NULL THEN ${excludedColumn(uniques.nodeId)}
        ELSE ${existingColumn(uniques.nodeId)}
      END,
      ${quotedColumn(uniques.concreteKind)} = CASE
        WHEN ${ownerMatches} THEN ${excludedColumn(uniques.concreteKind)}
        WHEN ${existingColumn(uniques.deletedAt)} IS NOT NULL THEN ${excludedColumn(uniques.concreteKind)}
        ELSE ${existingColumn(uniques.concreteKind)}
      END,
      ${quotedColumn(uniques.deletedAt)} = CASE
        WHEN ${ownerMatches} THEN NULL
        WHEN ${existingColumn(uniques.deletedAt)} IS NOT NULL THEN NULL
        ELSE ${existingColumn(uniques.deletedAt)}
      END
    RETURNING
      ${quotedColumn(uniques.nodeKind)} as node_kind,
      ${quotedColumn(uniques.constraintName)} as constraint_name,
      ${quotedColumn(uniques.key)} as key,
      ${quotedColumn(uniques.nodeId)} as node_id,
      ${quotedColumn(uniques.concreteKind)} as concrete_kind
  `;
}

/**
 * Builds the claim upsert used by the PostgreSQL node-write fusion CTE.
 *
 * The source relation is a backend-owned CTE with the fixed columns
 * `(graph_id, axis, constraint_name, key, node_id, concrete_kind)`. Keeping
 * this rendering beside the ordinary claim builders is important: the fused
 * path must make exactly the same owner/tombstone decision as
 * `buildInsertUnique` and `buildInsertUniqueBatch`.
 */
export function buildInsertUniqueFromSource(
  tables: Tables,
  dialect: SqlDialect,
  sourceAlias: string,
): SQL {
  const { uniques } = tables;
  const source = sql.identifier(sourceAlias);
  const sourceColumn = (name: string): SQL =>
    sql`${source}.${quotedColumn({ name })}`;
  const columns = sql.raw(
    `"${uniques.graphId.name}", "${uniques.nodeKind.name}", "${uniques.constraintName.name}", "${uniques.key.name}", "${uniques.nodeId.name}", "${uniques.concreteKind.name}", "${uniques.deletedAt.name}"`,
  );
  const conflictColumns = sql.raw(
    `"${uniques.graphId.name}", "${uniques.nodeKind.name}", "${uniques.constraintName.name}", "${uniques.key.name}"`,
  );
  const tableName = getTableName(uniques);
  const existingColumnByName = (columnName: string): SQL =>
    existingColumnFor(dialect, tableName, columnName);
  const ownerMatches = claimOwnerMatchesSql(
    drizzleSqlTag,
    (columnName) => existingColumnByName(columnName),
    (columnName) => excludedColumnByName(columnName),
    ownerColumnNames(uniques),
  );
  const existingColumn = (column: Readonly<{ name: string }>) =>
    existingColumnByName(column.name);

  return sql`
    INSERT INTO ${uniques} (${columns})
    SELECT
      ${sourceColumn("graph_id")}, ${sourceColumn("axis")},
      ${sourceColumn("constraint_name")}, ${sourceColumn("key")},
      ${sourceColumn("node_id")}, ${sourceColumn("concrete_kind")},
      ${sql.raw("NULL")}
    FROM ${source}
    ON CONFLICT (${conflictColumns})
    DO UPDATE SET
      ${quotedColumn(uniques.nodeId)} = CASE
        WHEN ${ownerMatches} THEN ${excludedColumn(uniques.nodeId)}
        WHEN ${existingColumn(uniques.deletedAt)} IS NOT NULL THEN ${excludedColumn(uniques.nodeId)}
        ELSE ${existingColumn(uniques.nodeId)}
      END,
      ${quotedColumn(uniques.concreteKind)} = CASE
        WHEN ${ownerMatches} THEN ${excludedColumn(uniques.concreteKind)}
        WHEN ${existingColumn(uniques.deletedAt)} IS NOT NULL THEN ${excludedColumn(uniques.concreteKind)}
        ELSE ${existingColumn(uniques.concreteKind)}
      END,
      ${quotedColumn(uniques.deletedAt)} = CASE
        WHEN ${ownerMatches} THEN NULL
        WHEN ${existingColumn(uniques.deletedAt)} IS NOT NULL THEN NULL
        ELSE ${existingColumn(uniques.deletedAt)}
      END
    RETURNING
      ${quotedColumn(uniques.nodeKind)} AS axis,
      ${quotedColumn(uniques.constraintName)} AS constraint_name,
      ${quotedColumn(uniques.key)} AS key,
      ${quotedColumn(uniques.nodeId)} AS node_id,
      ${quotedColumn(uniques.concreteKind)} AS concrete_kind
  `;
}

/**
 * Reads, without writing, the claims of a source relation that
 * {@link buildInsertUniqueFromSource} would refuse: one row per source claim
 * whose key a LIVE row holds for a different owner, naming that holder.
 *
 * The fused node write gates its writes on this read being empty. Its
 * data-modifying CTEs all run to completion, so an upsert's own verdict can
 * only withhold the writes that follow it — never one the same statement
 * already made. Reading the refusal first is what lets a refused claim leave
 * nothing behind. The source relation has the same fixed columns as the
 * upsert's, and the refusal is the complement of the upsert's take arms.
 */
export function buildForeignClaimHoldersFromSource(
  tables: Tables,
  sourceAlias: string,
): SQL {
  const { uniques } = tables;
  const source = sql.identifier(sourceAlias);
  const sourceColumn = (name: string): SQL =>
    sql`${source}.${quotedColumn({ name })}`;
  const held = sql.identifier("held_claim");
  const heldColumn = (column: Readonly<{ name: string }>): SQL =>
    sql`${held}.${quotedColumn(column)}`;
  const ownerMatches = claimOwnerMatchesSql(
    drizzleSqlTag,
    (columnName) => sql`${held}.${quotedColumn({ name: columnName })}`,
    (columnName) =>
      columnName === uniques.nodeId.name ?
        sourceColumn("node_id")
      : sourceColumn("concrete_kind"),
    ownerColumnNames(uniques),
  );

  return sql`
    SELECT
      ${sourceColumn("ordinal")} AS ordinal,
      ${sourceColumn("axis")} AS axis,
      ${sourceColumn("constraint_name")} AS constraint_name,
      ${sourceColumn("key")} AS key,
      ${heldColumn(uniques.nodeId)} AS holder_id,
      ${heldColumn(uniques.concreteKind)} AS holder_kind
    FROM ${source}
    JOIN ${uniques} AS ${held}
      ON ${heldColumn(uniques.graphId)} = ${sourceColumn("graph_id")}
     AND ${heldColumn(uniques.nodeKind)} = ${sourceColumn("axis")}
     AND ${heldColumn(uniques.constraintName)} = ${sourceColumn("constraint_name")}
     AND ${heldColumn(uniques.key)} = ${sourceColumn("key")}
    WHERE ${heldColumn(uniques.deletedAt)} IS NULL
      AND NOT (${ownerMatches})
  `;
}

/**
 * Builds the owner-scoped soft DELETE that releases a uniqueness claim.
 * Uses raw column name in SET clause.
 *
 * The owner pair `(concrete_kind, node_id)` is always part of the predicate:
 * a release gives up the claims THIS node holds, never a namesake's under
 * another kind and never one that predates this node's write. `nodeKind`
 * additionally restricts the release to one claim axis — see
 * {@link DeleteUniqueParams} for the two shapes and who issues each.
 */
export function buildDeleteUnique(
  tables: Tables,
  params: DeleteUniqueParams,
  timestamp: string,
): SQL {
  const { uniques } = tables;

  const axisTerm =
    params.nodeKind === undefined ?
      sql``
    : sql` AND ${uniques.nodeKind} = ${params.nodeKind}`;

  return sql`
    UPDATE ${uniques}
    SET ${quotedColumn(uniques.deletedAt)} = ${timestamp}
    WHERE ${uniques.graphId} = ${params.graphId}
      AND ${uniques.concreteKind} = ${params.concreteKind}
      AND ${uniques.nodeId} = ${params.nodeId}
      AND ${uniques.constraintName} = ${params.constraintName}
      AND ${uniques.key} = ${params.key}${axisTerm}
      AND ${uniques.deletedAt} IS NULL
  `;
}

/**
 * Builds the soft DELETE that releases the live claims one node holds, by
 * owner rather than by key — see {@link ReleaseUniquesByOwnerParams}.
 *
 * An empty `constraintNames` releases nothing; the backend issues no statement
 * for it. The owner predicate is served by the
 * `(graph_id, concrete_kind, node_id)` owner index. The kept claims are one
 * flat row-value list, so the predicate's depth does not grow with the number
 * of claims kept; the backend sizes each statement to its bind budget.
 */
export function buildReleaseUniquesByOwner(
  tables: Tables,
  params: ReleaseUniquesByOwnerParams,
  timestamp: string,
): SQL {
  const { uniques } = tables;
  const constraintTerm =
    params.constraintNames.length === 0 ?
      sql` AND 1 = 0`
    : sql` AND ${uniques.constraintName} IN (${sql.join(
        params.constraintNames.map((name) => sql`${name}`),
        sql`, `,
      )})`;
  const keepTerm =
    params.keep.length === 0 ?
      sql``
    : sql` AND (${uniques.constraintName}, ${uniques.key}) NOT IN (VALUES ${sql.join(
        params.keep.map((kept) => sql`(${kept.constraintName}, ${kept.key})`),
        sql`, `,
      )})`;

  return sql`
    UPDATE ${uniques}
    SET ${quotedColumn(uniques.deletedAt)} = ${timestamp}
    WHERE ${uniques.graphId} = ${params.graphId}
      AND ${uniques.concreteKind} = ${params.concreteKind}
      AND ${uniques.nodeId} = ${params.nodeId}
      AND ${uniques.deletedAt} IS NULL${constraintTerm}${keepTerm}
  `;
}

/**
 * Builds the SELECT of the live claim keys one owner holds under one
 * constraint, at every axis (`key` column; a key held at two axes appears
 * twice). Served by the `(graph_id, concrete_kind, node_id)` owner index.
 */
export function buildOwnerClaimKeys(
  tables: Tables,
  params: OwnerClaimKeysParams,
): SQL {
  const { uniques } = tables;
  return sql`
    SELECT ${uniques.key} AS key FROM ${uniques}
    WHERE ${uniques.graphId} = ${params.graphId}
      AND ${uniques.concreteKind} = ${params.concreteKind}
      AND ${uniques.nodeId} = ${params.nodeId}
      AND ${uniques.constraintName} = ${params.constraintName}
      AND ${uniques.deletedAt} IS NULL
  `;
}

/**
 * Builds a hard DELETE query for all uniqueness entries for a node.
 */
export function buildHardDeleteUniquesByNode(
  tables: Tables,
  graphId: string,
  concreteKind: string,
  nodeId: string,
): SQL {
  return buildHardDeleteUniquesByNodeIds(tables, {
    graphId,
    concreteKind,
    nodeIds: [nodeId],
  });
}

/**
 * Builds a hard DELETE for every uniqueness entry owned by concrete nodes, or
 * for the live ones alone.
 */
export function buildHardDeleteUniquesByNodeIds(
  tables: Tables,
  params: HardDeleteUniquesByNodeIdsParams,
): SQL {
  const { uniques } = tables;

  return sql`
    DELETE FROM ${uniques}
    WHERE ${uniques.graphId} = ${params.graphId}
      AND ${uniques.concreteKind} = ${params.concreteKind}
      AND ${uniques.nodeId} IN (${sql.join(
        params.nodeIds.map((nodeId) => sql`${nodeId}`),
        sql`, `,
      )})${params.liveOnly === true ? sql` AND ${uniques.deletedAt} IS NULL` : sql.empty()}
  `;
}

/** Builds the hard DELETE of the live entries nodes hold under some constraints. */
export function buildHardDeleteUniquesByConstraints(
  tables: Tables,
  params: HardDeleteUniquesByConstraintsParams,
): SQL {
  const { uniques } = tables;
  const list = (values: readonly string[]): SQL =>
    sql.join(
      values.map((value) => sql`${value}`),
      sql`, `,
    );
  return sql`
    DELETE FROM ${uniques}
    WHERE ${uniques.graphId} = ${params.graphId}
      AND ${uniques.concreteKind} = ${params.concreteKind}
      AND ${uniques.nodeId} IN (${list(params.nodeIds)})
      AND ${uniques.constraintName} IN (${list(params.constraintNames)})
      AND ${uniques.deletedAt} IS NULL
  `;
}

// Re-exported from its new owner so `operations/strategy.ts:117,256,597-600`
// sees no change.
export { buildHardDeleteUniquesByConcreteKind } from "../../../store/claims/removal-sql";

/**
 * Builds a SELECT query to check for uniqueness violations.
 */
export function buildCheckUnique(
  tables: Tables,
  params: Bindable<Omit<CheckUniqueParams, "includeDeleted">> &
    Pick<CheckUniqueParams, "includeDeleted">,
): SQL {
  const { uniques } = tables;

  if (params.includeDeleted) {
    return sql`
      SELECT * FROM ${uniques}
      WHERE ${uniques.graphId} = ${params.graphId}
        AND ${uniques.nodeKind} = ${params.nodeKind}
        AND ${uniques.constraintName} = ${params.constraintName}
        AND ${uniques.key} = ${params.key}
    `;
  }

  return sql`
    SELECT * FROM ${uniques}
    WHERE ${uniques.graphId} = ${params.graphId}
      AND ${uniques.nodeKind} = ${params.nodeKind}
      AND ${uniques.constraintName} = ${params.constraintName}
      AND ${uniques.key} = ${params.key}
      AND ${uniques.deletedAt} IS NULL
  `;
}

/** The alias each column of the entry has in a {@link buildFindUniqueHolders} row. */
export const UNIQUE_HOLDER_CLAIM_COLUMNS = {
  node_kind: "claim_node_kind",
  key: "claim_key",
  node_id: "claim_node_id",
  concrete_kind: "claim_concrete_kind",
  deleted_at: "claim_deleted_at",
} as const;

/**
 * Builds a SELECT query for uniqueness entries beside the nodes that own them.
 * An entry whose node is gone has a row with no node columns.
 */
export function buildFindUniqueHolders(
  tables: Tables,
  params: Bindable<
    Pick<FindUniqueHoldersParams, "graphId" | "constraintName">
  > &
    Pick<FindUniqueHoldersParams, "includeDeleted"> &
    Readonly<{ nodeKinds: BoundIds; keys: BoundIds }>,
): SQL {
  const { uniques, nodes } = tables;
  const alias = UNIQUE_HOLDER_CLAIM_COLUMNS;
  const live =
    params.includeDeleted ? sql`` : sql` AND ${uniques.deletedAt} IS NULL`;

  return sql`
    SELECT ${uniques.nodeKind} AS ${sql.identifier(alias.node_kind)},
      ${uniques.key} AS ${sql.identifier(alias.key)},
      ${uniques.nodeId} AS ${sql.identifier(alias.node_id)},
      ${uniques.concreteKind} AS ${sql.identifier(alias.concrete_kind)},
      ${uniques.deletedAt} AS ${sql.identifier(alias.deleted_at)},
      ${nodes}.*
    FROM ${uniques}
    LEFT JOIN ${nodes}
      ON ${nodes.graphId} = ${uniques.graphId}
      AND ${nodes.kind} = ${uniques.concreteKind}
      AND ${nodes.id} = ${uniques.nodeId}
    WHERE ${uniques.graphId} = ${params.graphId}
      AND ${isOneOfIds(uniques.nodeKind, params.nodeKinds)}
      AND ${uniques.constraintName} = ${params.constraintName}
      AND ${isOneOfIds(uniques.key, params.keys)}${live}
  `;
}

/**
 * Builds a SELECT query to batch-check uniqueness entries by multiple keys.
 */
export function buildCheckUniqueBatch(
  tables: Tables,
  params: CheckUniqueBatchParams,
): SQL {
  const { uniques } = tables;

  const keyPlaceholders = sql.join(
    params.keys.map((key) => sql`${key}`),
    sql`, `,
  );

  if (params.includeDeleted) {
    return sql`
      SELECT * FROM ${uniques}
      WHERE ${uniques.graphId} = ${params.graphId}
        AND ${uniques.nodeKind} = ${params.nodeKind}
        AND ${uniques.constraintName} = ${params.constraintName}
        AND ${uniques.key} IN (${keyPlaceholders})
    `;
  }

  return sql`
    SELECT * FROM ${uniques}
    WHERE ${uniques.graphId} = ${params.graphId}
      AND ${uniques.nodeKind} = ${params.nodeKind}
      AND ${uniques.constraintName} = ${params.constraintName}
      AND ${uniques.key} IN (${keyPlaceholders})
      AND ${uniques.deletedAt} IS NULL
  `;
}
