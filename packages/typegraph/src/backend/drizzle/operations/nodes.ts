import { type AnyColumn, type Placeholder, type SQL, sql } from "drizzle-orm";

import { CompilerInvariantError } from "../../../errors";
import { getDialect } from "../../../query/dialect";
import { sql as portableSql } from "../../../query/sql-fragment";
import { resolveStampedValidityLowerBound } from "../../../utils/date";
import type {
  AtomicNodeBatchEntry,
  AtomicNodeBatchResultMode,
  AtomicNodeDeleteBatchInput,
  AtomicNodePostimageEntry,
  AtomicNodeReplacementEntry,
  AtomicNodeResolvedUpdateEntry,
} from "../../capabilities/atomic-mutation-program";
import {
  nodeSetUpdateExpectationPredicate,
  nodeSetUpdatePatch,
} from "../../node-set-update-bindings";
import type {
  CompareAndSetNodeParams,
  DeleteNodeParams,
  HardDeleteNodeParams,
  HardDeleteNodesBatchParams,
  InsertNodeParams,
  ResolvedNodeUpdateBatchParams,
  SchemaWriteFenceParams,
  SqlDialect,
  UpdateNodeParams,
  UpdateNodeSetParams,
} from "../../types";
import { toDrizzleSql } from "../execution/types";
import { buildAtomicDeletedNodeClaimReleaseWithSchemaFence } from "./atomic-node-claims";
import type { AtomicContributionEvidence } from "./contribution-evidence";
import {
  DIALECT_WRITES_IN_CTE,
  FENCED_DELETE_ROWS,
  fencedDeleteStatement,
  VERIFIED_WRITE_ROWS,
  verifiedWriteStatement,
} from "./fused-program-statements";
import { buildSchemaFenceProbe } from "./schema";
import {
  castBoundValueForColumn,
  codePointOrderKey,
  edgeAtEitherEndpoint,
  expectedValidFromPredicate,
  nodeColumnList,
  qualifiedColumn,
  quotedColumn,
  type RowLockClause,
  sqlNull,
  type Tables,
} from "./shared";
import { statementRelationNames } from "./statement-relation-names";
import { type Bindable } from "./statement-templates";

const INITIAL_NODE_VERSION = 1;
const NODE_VERSION_INCREMENT = 1;

function atomicNodeCreatePostimage(
  entry: Pick<AtomicNodePostimageEntry, "params">,
  timestamp: string,
) {
  const params = entry.params;
  return {
    graphId: params.graphId,
    kind: params.kind,
    id: params.id,
    propsJson: JSON.stringify(params.props),
    version: INITIAL_NODE_VERSION,
    // The temporal inventory requires the owner and its input on one line.
    // prettier-ignore
    validFrom: resolveStampedValidityLowerBound(params.validFrom, params.validTo, timestamp),
    validTo: params.validTo,
    createdAt: timestamp,
    updatedAt: timestamp,
  } as const;
}

function atomicNodeUpdatePostimage(
  entry: AtomicNodeResolvedUpdateEntry,
  timestamp: string,
) {
  return {
    graphId: entry.graphId,
    kind: entry.kind,
    id: entry.id,
    propsJson: JSON.stringify(entry.props),
    version: entry.expectedVersion + NODE_VERSION_INCREMENT,
    updatedAt: timestamp,
  } as const;
}

function isAtomicNodeBatchEntry(
  entry: AtomicNodePostimageEntry,
): entry is AtomicNodeBatchEntry {
  return "idSource" in entry;
}

export type NodeInsertValues = Readonly<{
  graphId: string;
  kind: string;
  id: string;
  props: string | undefined;
  lowerBound: string | undefined;
  validTo: string | undefined;
  timestamp: string;
}>;

export type NodeInsertPlaceholders = Readonly<
  Record<keyof NodeInsertValues, Placeholder>
>;

/** Resolve each value before choosing a fresh or precompiled insert. */
export function nodeInsertValues(
  params: InsertNodeParams,
  timestamp: string,
): NodeInsertValues {
  const props = JSON.stringify(params.props);
  return {
    graphId: params.graphId,
    kind: params.kind,
    id: params.id,
    props,
    // prettier-ignore
    lowerBound: resolveStampedValidityLowerBound(params.validFrom, params.validTo, timestamp),
    validTo: params.validTo ?? undefined,
    timestamp,
  };
}

function nodeInsertValuesSql(
  values: NodeInsertValues,
  placeholders: NodeInsertPlaceholders | undefined,
): SQL {
  const bound = placeholders ?? values;
  const lower =
    values.lowerBound === undefined ? sqlNull(undefined) : bound.lowerBound;
  const upper =
    values.validTo === undefined ? sqlNull(undefined) : bound.validTo;
  // eslint-disable-next-line unicorn/template-indent -- Match the enclosing INSERT indentation.
  return sql`${bound.graphId}, ${bound.kind}, ${bound.id}, ${bound.props},
      1, ${lower}, ${upper},
      ${bound.timestamp}, ${bound.timestamp}`;
}

/**
 * Builds an INSERT query for a node.
 * Uses raw column names in the column list (required by SQL syntax).
 *
 * The stored lower bound is decided by {@link resolveStampedValidityLowerBound}
 * against the very `timestamp` this statement binds into `created_at` /
 * `updated_at`, so a row cannot be stamped with a bound that disagrees with the
 * instant it was created at. Deciding it HERE — below the store, below
 * interchange, below trusted import — is what makes "no write stores a window
 * readable at no coordinate" hold for every `GraphBackend` caller rather than for
 * the store paths one reviewer enumerated.
 */
export function buildInsertNode(
  tables: Tables,
  params: InsertNodeParams,
  timestamp: string,
): SQL {
  return buildInsertNodeFromValues(tables, nodeInsertValues(params, timestamp));
}

export function buildInsertNodeFromValues(
  tables: Tables,
  values: NodeInsertValues,
  placeholders?: NodeInsertPlaceholders,
): SQL {
  const { nodes } = tables;
  const columns = nodeColumnList(nodes);

  return sql`
    INSERT INTO ${nodes} (${columns})
    VALUES (
      ${nodeInsertValuesSql(values, placeholders)}
    )
    RETURNING *
  `;
}

/**
 * Builds an insert that reports an occupied node primary key as an ordinary
 * no-row result. This is deliberately a `DO NOTHING` rather than a caught
 * duplicate error: PostgreSQL marks a transaction failed after a constraint
 * violation, while this statement keeps the frame usable for the follow-up
 * live/tombstone read.
 */
export function buildInsertNodeIfAbsent(
  tables: Tables,
  params: InsertNodeParams,
  timestamp: string,
): SQL {
  const { nodes } = tables;
  const propsJson = JSON.stringify(params.props);
  const columns = nodeColumnList(nodes);
  const conflictColumns = sql.join(
    [nodes.graphId, nodes.kind, nodes.id].map((column) =>
      sql.identifier(column.name),
    ),
    sql`, `,
  );

  return sql`
    INSERT INTO ${nodes} (${columns})
    VALUES (
      ${params.graphId}, ${params.kind}, ${params.id}, ${propsJson},
      1, ${sqlNull(resolveStampedValidityLowerBound(params.validFrom, params.validTo, timestamp))}, ${sqlNull(params.validTo)},
      ${timestamp}, ${timestamp}
    )
    ON CONFLICT (${conflictColumns}) DO NOTHING
    RETURNING *
  `;
}

/**
 * The one-statement schema-fenced counterpart to `buildInsertNodeIfAbsent`.
 * The caller supplies the dialect-owned lock clause: PostgreSQL uses `FOR
 * SHARE`; SQLite's `BEGIN IMMEDIATE` is already its transaction fence.
 */
export function buildInsertNodeIfAbsentWithSchemaFence(
  tables: Tables,
  params: InsertNodeParams,
  timestamp: string,
  schemaFence: SchemaWriteFenceParams,
  schemaLockClause: SQL,
): SQL {
  const { nodes, schemaVersions } = tables;
  const propsJson = JSON.stringify(params.props);
  const columns = nodeColumnList(nodes);
  const conflictColumns = sql.join(
    [nodes.graphId, nodes.kind, nodes.id].map((column) =>
      sql.identifier(column.name),
    ),
    sql`, `,
  );

  return sql`
    INSERT INTO ${nodes} (${columns})
    SELECT
      ${params.graphId}, ${params.kind}, ${params.id}, ${propsJson},
      1, ${sqlNull(resolveStampedValidityLowerBound(params.validFrom, params.validTo, timestamp))}, ${sqlNull(params.validTo)},
      ${timestamp}, ${timestamp}
    FROM (
      SELECT ${schemaVersions.version}
      FROM ${schemaVersions}
      WHERE ${schemaVersions.graphId} = ${schemaFence.graphId}
        AND ${schemaVersions.version} = ${schemaFence.expectedVersion}
        AND ${schemaVersions.isActive} = TRUE
      ${schemaLockClause}
    ) AS "schema_fence"
    WHERE TRUE
    ON CONFLICT (${conflictColumns}) DO NOTHING
    RETURNING *
  `;
}

/** Schema-fenced fresh-id node insert; no identity conflict is expected. */
export function buildInsertNodeWithSchemaFence(
  tables: Tables,
  params: InsertNodeParams,
  timestamp: string,
  schemaFence: SchemaWriteFenceParams,
  schemaLockClause: SQL,
): SQL {
  return buildInsertNodeWithSchemaFenceFromValues(
    tables,
    nodeInsertValues(params, timestamp),
    schemaFence,
    schemaLockClause,
  );
}

export function buildInsertNodeWithSchemaFenceFromValues(
  tables: Tables,
  values: NodeInsertValues,
  schemaFence: Readonly<{
    graphId: string | Placeholder;
    expectedVersion: number | Placeholder;
  }>,
  schemaLockClause: SQL,
  placeholders?: NodeInsertPlaceholders,
): SQL {
  const { nodes, schemaVersions } = tables;
  const columns = nodeColumnList(nodes);

  return sql`
    INSERT INTO ${nodes} (${columns})
    SELECT
      ${nodeInsertValuesSql(values, placeholders)}
    FROM (
      SELECT ${schemaVersions.version}
      FROM ${schemaVersions}
      WHERE ${schemaVersions.graphId} = ${schemaFence.graphId}
        AND ${schemaVersions.version} = ${schemaFence.expectedVersion}
        AND ${schemaVersions.isActive} = TRUE
      ${schemaLockClause}
    ) AS "schema_fence"
    RETURNING *
  `;
}

/**
 * Builds an INSERT query for a node without RETURNING payload.
 */
export function buildInsertNodeNoReturn(
  tables: Tables,
  params: InsertNodeParams,
  timestamp: string,
): SQL {
  const { nodes } = tables;
  const propsJson = JSON.stringify(params.props);
  const columns = nodeColumnList(nodes);

  return sql`
    INSERT INTO ${nodes} (${columns})
    VALUES (
      ${params.graphId}, ${params.kind}, ${params.id}, ${propsJson},
      1, ${sqlNull(resolveStampedValidityLowerBound(params.validFrom, params.validTo, timestamp))}, ${sqlNull(params.validTo)},
      ${timestamp}, ${timestamp}
    )
  `;
}

/**
 * Builds a batched INSERT query for nodes without RETURNING payload.
 */
export function buildInsertNodesBatch(
  tables: Tables,
  params: readonly InsertNodeParams[],
  timestamp: string,
): SQL {
  const { nodes } = tables;
  const columns = nodeColumnList(nodes);
  const values = params.map((nodeParams) => {
    const propsJson = JSON.stringify(nodeParams.props);
    return sql`(${nodeParams.graphId}, ${nodeParams.kind}, ${nodeParams.id}, ${propsJson}, 1, ${sqlNull(resolveStampedValidityLowerBound(nodeParams.validFrom, nodeParams.validTo, timestamp))}, ${sqlNull(nodeParams.validTo)}, ${timestamp}, ${timestamp})`;
  });

  return sql`
    INSERT INTO ${nodes} (${columns})
    VALUES ${sql.join(values, sql`, `)}
  `;
}

/**
 * Builds a batched INSERT query for nodes with RETURNING *.
 */
export function buildInsertNodesBatchReturning(
  tables: Tables,
  params: readonly InsertNodeParams[],
  timestamp: string,
): SQL {
  const { nodes } = tables;
  const columns = nodeColumnList(nodes);
  const values = params.map((nodeParams) => {
    const propsJson = JSON.stringify(nodeParams.props);
    return sql`(${nodeParams.graphId}, ${nodeParams.kind}, ${nodeParams.id}, ${propsJson}, 1, ${sqlNull(resolveStampedValidityLowerBound(nodeParams.validFrom, nodeParams.validTo, timestamp))}, ${sqlNull(nodeParams.validTo)}, ${timestamp}, ${timestamp})`;
  });

  return sql`
    INSERT INTO ${nodes} (${columns})
    VALUES ${sql.join(values, sql`, `)}
    RETURNING *
  `;
}

/**
 * Builds one schema-fenced multi-row node insert with one minimal result per
 * inserted row. Callers need only the inserted count; returning node payloads
 * would waste transport bandwidth for a no-return Store operation.
 * The fence is a CTE so the same active schema row gates every VALUES member;
 * the dialect supplies the lock clause (`FOR SHARE` on PostgreSQL and empty on
 * SQLite, whose native writer boundary supplies the exclusion).
 */
export function buildInsertNodesBatchWithSchemaFence(
  tables: Tables,
  params: readonly InsertNodeParams[],
  timestamp: string,
  schemaFence: SchemaWriteFenceParams,
  schemaLockClause: SQL,
): SQL {
  const { nodes, schemaVersions } = tables;
  const columns = nodeColumnList(nodes);
  const inputColumns = [
    nodes.graphId,
    nodes.kind,
    nodes.id,
    nodes.props,
    nodes.version,
    nodes.validFrom,
    nodes.validTo,
    nodes.createdAt,
    nodes.updatedAt,
  ];
  const inputColumnList = sql.raw(
    inputColumns
      .map((column) => `"${column.name.replaceAll('"', '""')}"`)
      .join(", "),
  );
  const inputSelect = sql.join(
    inputColumns.map((column) =>
      sql.raw(`"input_rows"."${column.name.replaceAll('"', '""')}"`),
    ),
    sql`, `,
  );
  const values = params.map((nodeParams) => {
    const propsJson = JSON.stringify(nodeParams.props);
    return sql`
      (
            ${castBoundValueForColumn(nodes.graphId, nodeParams.graphId)},
            ${castBoundValueForColumn(nodes.kind, nodeParams.kind)},
            ${castBoundValueForColumn(nodes.id, nodeParams.id)},
            ${castBoundValueForColumn(nodes.props, propsJson)},
            ${castBoundValueForColumn(nodes.version, 1)},
            ${castBoundValueForColumn(nodes.validFrom, sqlNull(resolveStampedValidityLowerBound(nodeParams.validFrom, nodeParams.validTo, timestamp)))},
            ${castBoundValueForColumn(nodes.validTo, sqlNull(nodeParams.validTo))},
            ${castBoundValueForColumn(nodes.createdAt, timestamp)},
            ${castBoundValueForColumn(nodes.updatedAt, timestamp)}
          )
    `;
  });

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
    )
    INSERT INTO ${nodes} (${columns})
    SELECT ${inputSelect}
    FROM "input_rows"
    CROSS JOIN "schema_fence"
    RETURNING 1 AS "inserted"
  `;
}

/**
 * Builds one schema-fenced atomic node batch statement.
 *
 * Generated identities use a plain INSERT. Caller identities use one
 * conflict-arbitrated upsert: tombstones are resurrected, while a live
 * incumbent assigns NULL to the NOT NULL `props` column. That deliberate
 * engine refusal is classified by the backend as a duplicate node identity,
 * and the native batch rolls back every earlier statement.
 */
function buildAtomicNodeWriteBatchWithSchemaFence(
  tables: Tables,
  entries: readonly AtomicNodePostimageEntry[],
  timestamp: string,
  schemaFence: SchemaWriteFenceParams,
  schemaLockClause: SQL,
  resultMode: AtomicNodeBatchResultMode,
  writeMode: "create" | "replace",
  writeGate?: SQL,
): SQL {
  const firstEntry = entries[0];
  if (firstEntry === undefined) {
    throw new CompilerInvariantError(
      "An atomic node batch statement needs at least one entry.",
    );
  }
  if (
    writeMode === "create" &&
    (!isAtomicNodeBatchEntry(firstEntry) ||
      !entries.every(
        (entry) =>
          isAtomicNodeBatchEntry(entry) &&
          entry.idSource === firstEntry.idSource,
      ))
  ) {
    throw new CompilerInvariantError(
      "An atomic node batch statement cannot mix identity sources.",
    );
  }
  const generated =
    writeMode === "create" &&
    isAtomicNodeBatchEntry(firstEntry) &&
    firstEntry.idSource === "generated";
  const { nodes, schemaVersions } = tables;
  const columns = nodeColumnList(nodes);
  const inputColumns = [
    nodes.graphId,
    nodes.kind,
    nodes.id,
    nodes.props,
    nodes.version,
    nodes.validFrom,
    nodes.validTo,
    nodes.createdAt,
    nodes.updatedAt,
  ];
  const inputColumnList = sql.raw(
    inputColumns
      .map((column) => `"${column.name.replaceAll('"', '""')}"`)
      .join(", "),
  );
  const inputSelect = sql.join(
    inputColumns.map((column) =>
      sql.raw(`"input_rows"."${column.name.replaceAll('"', '""')}"`),
    ),
    sql`, `,
  );
  const values = entries.map((entry) => {
    const postimage = atomicNodeCreatePostimage(entry, timestamp);
    return sql`
      (
        ${castBoundValueForColumn(nodes.graphId, postimage.graphId)},
        ${castBoundValueForColumn(nodes.kind, postimage.kind)},
        ${castBoundValueForColumn(nodes.id, postimage.id)},
        ${castBoundValueForColumn(nodes.props, postimage.propsJson)},
        ${castBoundValueForColumn(nodes.version, postimage.version)},
        ${castBoundValueForColumn(nodes.validFrom, sqlNull(postimage.validFrom))},
        ${castBoundValueForColumn(nodes.validTo, sqlNull(postimage.validTo))},
        ${castBoundValueForColumn(nodes.createdAt, postimage.createdAt)},
        ${castBoundValueForColumn(nodes.updatedAt, postimage.updatedAt)}
      )
    `;
  });
  const resultClause =
    resultMode === "rows" ? sql`RETURNING *` : sql`RETURNING 1 AS "inserted"`;
  const conflictColumns = sql.join(
    [nodes.graphId, nodes.kind, nodes.id].map((column) =>
      sql.identifier(column.name),
    ),
    sql`, `,
  );
  const targetAlias = "atomic_node_target";
  const currentVersion = qualifiedColumn(targetAlias, nodes.version);
  const currentValidFrom = qualifiedColumn(targetAlias, nodes.validFrom);
  const currentValidTo = qualifiedColumn(targetAlias, nodes.validTo);
  const currentDeletedAt = qualifiedColumn(targetAlias, nodes.deletedAt);
  const currentUpdatedAt = qualifiedColumn(targetAlias, nodes.updatedAt);
  const excluded = (column: Readonly<{ name: string }>): SQL =>
    sql.raw(`"excluded"."${column.name.replaceAll('"', '""')}"`);
  const resurrection = sql`
    ON CONFLICT (${conflictColumns}) DO UPDATE SET
      ${quotedColumn(nodes.props)} = CASE
        WHEN ${currentDeletedAt} IS NULL THEN NULL
        ELSE ${excluded(nodes.props)}
      END,
      ${quotedColumn(nodes.version)} = CASE
        WHEN ${currentDeletedAt} IS NULL THEN ${currentVersion}
        ELSE ${currentVersion} + 1
      END,
      ${quotedColumn(nodes.validFrom)} = CASE
        WHEN ${currentDeletedAt} IS NULL THEN ${currentValidFrom}
        ELSE ${excluded(nodes.validFrom)}
      END,
      ${quotedColumn(nodes.validTo)} = CASE
        WHEN ${currentDeletedAt} IS NULL THEN ${currentValidTo}
        ELSE ${excluded(nodes.validTo)}
      END,
      ${quotedColumn(nodes.deletedAt)} = CASE
        WHEN ${currentDeletedAt} IS NULL THEN ${currentDeletedAt}
        ELSE NULL
      END,
      ${quotedColumn(nodes.updatedAt)} = CASE
        WHEN ${currentDeletedAt} IS NULL THEN ${currentUpdatedAt}
        ELSE ${excluded(nodes.updatedAt)}
      END
  `;
  const replacement = sql`
    ON CONFLICT (${conflictColumns}) DO UPDATE SET
      ${quotedColumn(nodes.props)} = ${excluded(nodes.props)},
      ${quotedColumn(nodes.version)} = ${currentVersion} + 1,
      ${quotedColumn(nodes.validFrom)} = CASE
        WHEN ${currentDeletedAt} IS NULL THEN ${currentValidFrom}
        ELSE ${excluded(nodes.validFrom)}
      END,
      ${quotedColumn(nodes.validTo)} = CASE
        WHEN ${currentDeletedAt} IS NULL THEN ${currentValidTo}
        ELSE ${excluded(nodes.validTo)}
      END,
      ${quotedColumn(nodes.deletedAt)} = NULL,
      ${quotedColumn(nodes.updatedAt)} = ${excluded(nodes.updatedAt)}
  `;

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
    )
    INSERT INTO ${nodes} AS ${sql.identifier(targetAlias)} (${columns})
    SELECT ${inputSelect}
    FROM "input_rows"
    CROSS JOIN "schema_fence"
    ${
      // SQLite needs a WHERE clause to distinguish this INSERT ... SELECT's
      // trailing UPSERT clause from a join constraint.
      writeGate === undefined ?
        generated ? sql.empty()
        : sql`WHERE TRUE`
      : sql`WHERE ${writeGate}`
    }
    ${
      writeMode === "replace" ? replacement
      : generated ? sql.empty()
      : resurrection
    }
    ${resultClause}
  `;
}

/** Schema-fenced create batch with caller-id resurrection semantics. */
export function buildAtomicNodeBatchWithSchemaFence(
  tables: Tables,
  entries: readonly AtomicNodeBatchEntry[],
  timestamp: string,
  schemaFence: SchemaWriteFenceParams,
  schemaLockClause: SQL,
  resultMode: AtomicNodeBatchResultMode,
  writeGate?: SQL,
): SQL {
  return buildAtomicNodeWriteBatchWithSchemaFence(
    tables,
    entries,
    timestamp,
    schemaFence,
    schemaLockClause,
    resultMode,
    "create",
    writeGate,
  );
}

/** Schema-fenced blind replacement: create missing, replace live, revive tombstones. */
export function buildAtomicNodeReplacementBatchWithSchemaFence(
  tables: Tables,
  entries: readonly AtomicNodeReplacementEntry[],
  timestamp: string,
  schemaFence: SchemaWriteFenceParams,
  schemaLockClause: SQL,
  writeGate?: SQL,
): SQL {
  return buildAtomicNodeWriteBatchWithSchemaFence(
    tables,
    entries,
    timestamp,
    schemaFence,
    schemaLockClause,
    "rows",
    "replace",
    writeGate,
  );
}

/**
 * Builds a SELECT query to get a node by kind and id.
 * Returns the node regardless of deletion status (store layer handles filtering).
 */
export function buildGetNode(
  tables: Tables,
  graphId: string,
  kind: string,
  id: string,
  placeholders?: Readonly<{ graphId: Placeholder; kind: Placeholder; id: Placeholder }>,
): SQL {
  const { nodes } = tables;

  return sql`
    SELECT * FROM ${nodes}
    WHERE ${nodes.graphId} = ${placeholders?.graphId ?? graphId}
      AND ${nodes.kind} = ${placeholders?.kind ?? kind}
      AND ${nodes.id} = ${placeholders?.id ?? id}
  `;
}

/**
 * Builds a SELECT query to get multiple nodes by kind and ids.
 * Returns nodes regardless of deletion status (store layer handles filtering).
 */
export function buildGetNodes(
  tables: Tables,
  graphId: string | Placeholder,
  kind: string | Placeholder,
  ids: readonly (string | Placeholder)[],
): SQL {
  const { nodes } = tables;

  return sql`
    SELECT * FROM ${nodes}
    WHERE ${nodes.graphId} = ${graphId}
      AND ${nodes.kind} = ${kind}
      AND ${nodes.id} IN (${sql.join(
        ids.map((id) => sql`${id}`),
        sql`, `,
      )})
  `;
}

/**
 * Builds the `getNodes` read, ordered by id and row-locked by `rowLock`, so
 * concurrent lockers of overlapping id sets acquire their locks in one order.
 */
export function buildLockNodes(
  tables: Tables,
  dialect: SqlDialect,
  graphId: string,
  kind: string,
  ids: readonly string[],
  rowLock: RowLockClause,
): SQL {
  return sql`
    ${buildGetNodes(tables, graphId, kind, ids)}
    ORDER BY ${nodeIdLockOrder(dialect)}
    ${rowLock()}
  `;
}

/**
 * A `SELECT` that locks one kind's node rows by id, in the order every
 * node-row lock statement takes them, for a CTE of a statement whose own work
 * must not start before the rows are held. Selects only the id: its caller
 * consumes the lock, not the rows.
 */
export function buildLockNodeIds(
  tables: Tables,
  dialect: SqlDialect,
  graphId: string,
  kind: string,
  ids: readonly string[],
  rowLock: RowLockClause,
): SQL {
  const { nodes } = tables;
  return sql`
    SELECT ${nodes.id}
    FROM ${nodes}
    WHERE ${nodes.graphId} = ${graphId}
      AND ${nodes.kind} = ${kind}
      AND ${nodes.id} IN (${sql.join(
        ids.map((id) => sql`${id}`),
        sql`, `,
      )})
    ORDER BY ${nodeIdLockOrder(dialect)}
    ${rowLock()}
  `;
}

/**
 * The order node-row lock statements acquire their rows in: code point, the
 * order `compareCodePoints` sorts their chunks in, rather than the column's
 * collation, so chunk order and in-statement order agree on every database.
 */
function nodeIdLockOrder(dialect: SqlDialect): SQL {
  return codePointOrderKey(portableSql.identifier("id"), dialect);
}

export type NodeUpdateShape = Readonly<{
  key: string;
  incrementVersion: boolean;
  validToLeg: "resurrection" | "clear" | "keep" | "set";
  stampedLowerBound: string | undefined;
  validToIsNull: boolean;
  expectedValidFromLeg: "absent" | "null" | "bound";
  hasExpectedVersion: boolean;
  hasExpectedProps: boolean;
}>;

/** The builder and cache share every decision that changes statement structure. */
export function nodeUpdateShape(
  params: UpdateNodeParams,
  timestamp: string,
): NodeUpdateShape {
  const shape: Omit<NodeUpdateShape, "key"> = {
    incrementVersion: Boolean(params.incrementVersion),
    validToLeg:
      params.clearDeleted ? "resurrection"
      : params.clearValidTo === true ? "clear"
      : params.validTo === undefined ? "keep"
      : "set",
    stampedLowerBound:
      params.clearDeleted ? resolveStampedValidityLowerBound(params.validFrom, params.validTo, timestamp) : undefined,
    validToIsNull: params.validTo == undefined,
    expectedValidFromLeg:
      params.expectedValidFrom === undefined ? "absent"
      : params.expectedValidFrom === null ? "null"
      : "bound",
    hasExpectedVersion: params.expectedVersion !== undefined,
    hasExpectedProps: params.expectedProps !== undefined,
  };
  return {
    ...shape,
    key: [
      shape.incrementVersion ? "1" : "0",
      shape.validToLeg,
      shape.stampedLowerBound === undefined ? "null" : "bound",
      shape.validToIsNull ? "null" : "bound",
      shape.expectedValidFromLeg,
      shape.hasExpectedVersion ? "1" : "0",
      shape.hasExpectedProps ? "1" : "0",
    ].join(":"),
  };
}

export type NodeUpdatePlaceholders = Readonly<{
  props: Placeholder;
  timestamp: Placeholder;
  lowerBound: Placeholder;
  validTo: Placeholder;
  graphId: Placeholder;
  kind: Placeholder;
  id: Placeholder;
  expectedValidFrom: Placeholder;
  expectedVersion: Placeholder;
  expectedProps: Placeholder;
}>;

/**
 * Builds an UPDATE query for a node.
 * Uses raw column names in SET clause (required by SQL syntax).
 */
export function buildUpdateNode(
  tables: Tables,
  params: UpdateNodeParams,
  timestamp: string,
  placeholders?: NodeUpdatePlaceholders,
  shape: NodeUpdateShape = nodeUpdateShape(params, timestamp),
): SQL {
  const { nodes } = tables;
  const propsJson = placeholders?.props ?? JSON.stringify(params.props);

  const setParts: SQL[] = [
    sql`${quotedColumn(nodes.props)} = ${propsJson}`,
    sql`${quotedColumn(nodes.updatedAt)} = ${placeholders?.timestamp ?? timestamp}`,
  ];

  if (shape.incrementVersion) {
    setParts.push(
      sql`${quotedColumn(nodes.version)} = ${quotedColumn(nodes.version)} + 1`,
    );
  }

  // A resurrection RESETS the window: `valid_from` is rewritten rather than
  // retained (an edge retains it — see `buildUpdateEdge`), so this leg STAMPS a
  // bound when the caller states none, and it makes that choice through the same
  // owner every insert builder uses. Two consequences, both load-bearing. A
  // resurrection carrying only a past `validTo` — which `create` on a tombstoned
  // id reaches with nothing stated — stores NO lower bound instead of a window
  // readable at no coordinate, whoever called the backend (issue #407). And
  // `timestamp` remains only the fallback: the operations layer passes the
  // instant its inverted-window guard measured against as an explicit
  // `validFrom`, so the bound this stores is the bound that was checked rather
  // than a strictly later sample the guard never saw (issue #413).
  switch (shape.validToLeg) {
    case "resurrection": {
      setParts.push(
        sql`${quotedColumn(nodes.validFrom)} = ${shape.stampedLowerBound === undefined ? sql.raw("NULL") : placeholders?.lowerBound ?? shape.stampedLowerBound}`,
        sql`${quotedColumn(nodes.validTo)} = ${shape.validToIsNull ? sql.raw("NULL") : placeholders?.validTo ?? params.validTo}`,
      );
      break;
    }
    case "clear": {
      setParts.push(sql`${quotedColumn(nodes.validTo)} = NULL`);
      break;
    }
    case "set": {
      setParts.push(sql`${quotedColumn(nodes.validTo)} = ${placeholders?.validTo ?? params.validTo}`);
      break;
    }
    case "keep": {
      break;
    }
    // No default
  }

  if (shape.validToLeg === "resurrection") {
    setParts.push(sql`${quotedColumn(nodes.deletedAt)} = NULL`);
  }

  const setClause = sql.join(setParts, sql`, `);
  // The bound the CALLER read, when it read one — see
  // `UpdateNodeParams.expectedValidFrom`. Emitted on both legs: a resurrecting
  // upsert that decided from the tombstone's window is fenced on the same terms
  // as a live-row update.
  const expectedValidFrom = expectedValidFromPredicate(
    nodes.validFrom,
    shape.expectedValidFromLeg === "absent" ? undefined
    : shape.expectedValidFromLeg === "null" ? params.expectedValidFrom
    : placeholders?.expectedValidFrom ?? params.expectedValidFrom,
  );
  // The version and stored props of the row the caller planned this write
  // from — see `UpdateNodeParams.expectedVersion` / `expectedProps`. They
  // ride on this UPDATE, so a write that meets no concurrent writer issues no
  // statement it did not before.
  const expectedRow = sql.join(
    nodePreimageComparisons(nodeRowPreimageOperands(nodes), {
      version:
        shape.hasExpectedVersion ?
          sql`${placeholders?.expectedVersion ?? params.expectedVersion}`
        : undefined,
      props:
        shape.hasExpectedProps ?
          castBoundValueForColumn(nodes.props, placeholders?.expectedProps ?? params.expectedProps)
        : undefined,
    }).map((comparison) => sql` AND ${comparison}`),
  );

  if (shape.validToLeg === "resurrection") {
    return sql`
      UPDATE ${nodes}
      SET ${setClause}
      WHERE ${nodes.graphId} = ${placeholders?.graphId ?? params.graphId}
        AND ${nodes.kind} = ${placeholders?.kind ?? params.kind}
        AND ${nodes.id} = ${placeholders?.id ?? params.id}${expectedValidFrom}${expectedRow}
        AND ${nodes.deletedAt} IS NOT NULL
      RETURNING *
    `;
  }

  return sql`
    UPDATE ${nodes}
    SET ${setClause}
    WHERE ${nodes.graphId} = ${placeholders?.graphId ?? params.graphId}
      AND ${nodes.kind} = ${placeholders?.kind ?? params.kind}
      AND ${nodes.id} = ${placeholders?.id ?? params.id}${expectedValidFrom}${expectedRow}
      AND ${nodes.deletedAt} IS NULL
    RETURNING *
  `;
}

/**
 * Builds one guarded set update for distinct, live node after-images.
 *
 * Each member's preimage (the version and stored props it was planned from)
 * is checked twice, from one bound `expected_preimages` relation:
 *
 * - on the UPDATE's own target row, so a row the statement waits for (another
 *   writer holds it) is rechecked against its preimage when the wait ends.
 *   Under PostgreSQL READ COMMITTED a predicate inside an uncorrelated
 *   subquery is not re-evaluated by that recheck: a writer that changed the
 *   props and kept the version would otherwise be overwritten;
 * - as one count gate over the statement's snapshot, so a member that already
 *   moved when the statement started makes it update none of them. It
 *   looks each member up in a subquery of its own: given a join, PostgreSQL
 *   reads every live row of the kind until the table has been analyzed.
 *
 * A member the recheck excludes leaves the statement writing fewer rows than
 * it was given. The batch stays all-or-nothing through the program's terminal
 * postimage assertion ({@link buildAssertAtomicNodeMutationPostimages}), which
 * compares the rows holding the postimage with the number expected and fails
 * the whole submission when they differ, so no partial batch commits and the
 * caller re-reads and plans again.
 */
export function buildAtomicNodeResolvedUpdateBatch(
  tables: Tables,
  entries: readonly AtomicNodeResolvedUpdateEntry[],
  timestamp: string,
  schemaFence: SchemaWriteFenceParams,
  schemaLockClause: SQL,
): SQL {
  const { nodes, schemaVersions } = tables;
  const first = entries[0];
  if (first === undefined) return sql`SELECT 1 WHERE FALSE`;
  const firstPostimage = atomicNodeUpdatePostimage(first, timestamp);
  const postimages = [
    firstPostimage,
    ...entries
      .slice(1)
      .map((entry) => atomicNodeUpdatePostimage(entry, timestamp)),
  ];
  const propsCases = postimages.map(
    (postimage) =>
      sql`WHEN ${postimage.id} THEN ${castBoundValueForColumn(nodes.props, postimage.propsJson)}`,
  );
  const expected = sql.identifier("expected_preimages");
  const id = sql.identifier("id");
  const expectedVersion = sql.identifier("expected_version");
  const expectedProps = sql.identifier("expected_props");
  // Bound once and joined by both checks below, so the target predicate
  // costs no bind parameter the count gate did not already bind.
  const expectedRows = entries.map(
    (entry) =>
      sql`(${castBoundValueForColumn(nodes.id, entry.id)}, ${castBoundValueForColumn(nodes.version, entry.expectedVersion)}, ${castBoundValueForColumn(nodes.props, entry.expectedProps)})`,
  );
  const rowPreimage = nodeRowPreimageOperands(nodes);
  const expectedPreimage = {
    version: sql`${expected}.${expectedVersion}`,
    props: sql`${expected}.${expectedProps}`,
  };

  return sql`
    WITH "schema_fence" AS (
      SELECT ${schemaVersions.version}
      FROM ${schemaVersions}
      WHERE ${schemaVersions.graphId} = ${schemaFence.graphId}
        AND ${schemaVersions.version} = ${schemaFence.expectedVersion}
        AND ${schemaVersions.isActive} = TRUE
      ${schemaLockClause}
    ),
    ${expected} (${sql.join([id, expectedVersion, expectedProps], sql`, `)}) AS (
      VALUES ${sql.join(expectedRows, sql`, `)}
    )
    UPDATE ${nodes}
    SET ${quotedColumn(nodes.props)} = CASE ${nodes.id}
          ${sql.join(propsCases, sql` `)}
          ELSE ${nodes.props}
        END,
        ${quotedColumn(nodes.updatedAt)} = ${firstPostimage.updatedAt},
        ${quotedColumn(nodes.version)} = ${nodes.version} + ${sql.raw(String(NODE_VERSION_INCREMENT))}
    WHERE ${nodes.graphId} = ${first.graphId}
      AND ${nodes.kind} = ${first.kind}
      AND ${nodes.deletedAt} IS NULL
      AND ${nodes.id} IN (${sql.join(
        entries.map((entry) => sql`${entry.id}`),
        sql`, `,
      )})
      AND EXISTS (
        SELECT 1
        FROM ${expected}
        WHERE ${expected}.${id} = ${nodes.id}
          AND ${nodePreimagePredicate(expectedPreimage, rowPreimage)}
      )
      AND (
        SELECT COUNT(*)
        FROM ${expected}
        CROSS JOIN "schema_fence"
        WHERE (
          SELECT COUNT(*)
          FROM ${nodes}
          WHERE ${nodes.graphId} = ${first.graphId}
            AND ${nodes.kind} = ${first.kind}
            AND ${nodes.id} = ${expected}.${id}
            AND ${nodes.deletedAt} IS NULL
            AND ${nodePreimagePredicate(rowPreimage, expectedPreimage)}
        ) = 1
      ) = ${entries.length}
    RETURNING *
  `;
}

/**
 * One side of a node preimage comparison: an expression for the row's
 * `version` and one for its stored `props`. A side that leaves one unstated
 * (a single-row update whose caller stated no expected version) compares
 * nothing for it.
 */
export type NodePreimageOperands = Readonly<{
  version: SQL | undefined;
  props: SQL | undefined;
}>;

/** The node row's own `version` and `props` columns, as preimage operands. */
function nodeRowPreimageOperands(
  nodes: Tables["nodes"],
): NodePreimageOperands {
  return { version: sql`${nodes.version}`, props: sql`${nodes.props}` };
}

/**
 * THE preimage comparison a node row write carries for the row its caller
 * read and decided it from: `version = <the version read>` and
 * `props = <the stored props read>`, each where both sides state it, in that
 * order, `left` on the left of each `=`. The version alone does not identify
 * a row across a hard delete and recreate under the same id, which starts
 * again at version 1 (and, within one millisecond of the application clock,
 * matches on every timestamp too); the props are what every decision the
 * write carries — the merged patch, the uniqueness claim transition — was
 * derived from, so a row that holds other props matches nothing.
 *
 * The one owner of that comparison: the single-row UPDATE states it against
 * bound values, and both resolved batches against a bound relation of
 * per-member preimages (`expected_updates`, `expected_preimages`) — on the
 * UPDATE's own target row and in their count gates — so no site checks less
 * of a read row than another does.
 */
export function nodePreimageComparisons(
  left: NodePreimageOperands,
  right: NodePreimageOperands,
): readonly SQL[] {
  const comparisons: SQL[] = [];
  if (left.version !== undefined && right.version !== undefined) {
    comparisons.push(sql`${left.version} = ${right.version}`);
  }
  if (left.props !== undefined && right.props !== undefined) {
    comparisons.push(sql`${left.props} = ${right.props}`);
  }
  return comparisons;
}

/**
 * {@link nodePreimageComparisons} as one conjunction, for a site that states
 * both operands in full (a batch's per-member relation against the row).
 */
function nodePreimagePredicate(
  left: NodePreimageOperands,
  right: NodePreimageOperands,
): SQL {
  return sql.join([...nodePreimageComparisons(left, right)], sql` AND `);
}

/**
 * Builds the portable half of a resolved update batch. Unlike the atomic
 * program form this deliberately has no schema fence: its caller already owns
 * the graph write transaction and may be capture-wrapped. The version count
 * gate still makes every replacement one all-or-nothing row transition.
 */
export function buildResolvedNodeUpdateBatch(
  tables: Tables,
  params: ResolvedNodeUpdateBatchParams,
  timestamp: string,
  rowLockClause: SQL,
): SQL {
  const entries = params.entries;
  const first = entries[0];
  if (first === undefined) return sql`SELECT 1 WHERE FALSE`;
  const expected = sql.identifier("expected_updates");
  const eligible = sql.identifier("eligible_updates");
  const id = sql.identifier("id");
  const props = sql.identifier("props");
  const expectedVersion = sql.identifier("expected_version");
  const expectedProps = sql.identifier("expected_props");
  const expectedColumns = sql.join(
    [id, props, expectedVersion, expectedProps],
    sql`, `,
  );
  // The expected version and stored props ride as joined columns rather than
  // as bound operands: they differ per member.
  const expectedRows = entries.map(
    (entry) =>
      sql`(${castBoundValueForColumn(tables.nodes.id, entry.id)}, ${castBoundValueForColumn(tables.nodes.props, JSON.stringify(entry.props))}, ${castBoundValueForColumn(tables.nodes.version, entry.expectedVersion)}, ${castBoundValueForColumn(tables.nodes.props, entry.expectedProps)})`,
  );
  const rowPreimage = nodeRowPreimageOperands(tables.nodes);
  const expectedPreimage = {
    version: sql`${expected}.${expectedVersion}`,
    props: sql`${expected}.${expectedProps}`,
  };
  return sql`
    WITH ${expected} (${expectedColumns}) AS (
      VALUES ${sql.join(expectedRows, sql`, `)}
    ),
    ${eligible} (${id}) AS (
      SELECT ${expected}.${id}
      FROM ${tables.nodes}
      JOIN ${expected}
        ON ${tables.nodes.id} = ${expected}.${id}
       AND ${nodePreimagePredicate(rowPreimage, expectedPreimage)}
      WHERE ${tables.nodes.graphId} = ${first.graphId}
        AND ${tables.nodes.kind} = ${first.kind}
        AND ${tables.nodes.deletedAt} IS NULL
      ORDER BY ${tables.nodes.id}
      ${rowLockClause}
    )
    UPDATE ${tables.nodes}
    SET ${quotedColumn(tables.nodes.props)} = (
          SELECT ${expected}.${props}
          FROM ${expected}
          WHERE ${expected}.${id} = ${tables.nodes.id}
        ),
        ${quotedColumn(tables.nodes.updatedAt)} = ${timestamp},
        ${quotedColumn(tables.nodes.version)} = ${tables.nodes.version} + ${sql.raw(String(NODE_VERSION_INCREMENT))}
    WHERE ${tables.nodes.graphId} = ${first.graphId}
      AND ${tables.nodes.kind} = ${first.kind}
      AND ${tables.nodes.deletedAt} IS NULL
      AND ${tables.nodes.id} IN (SELECT ${id} FROM ${eligible})
      AND EXISTS (
        SELECT 1
        FROM ${expected}
        WHERE ${expected}.${id} = ${tables.nodes.id}
          AND ${nodePreimagePredicate(expectedPreimage, rowPreimage)}
      )
      AND (SELECT COUNT(*) FROM ${eligible}) = ${entries.length}
    RETURNING *
  `;
}

/**
 * Terminal database assertion for an atomic resolved node mutation set.
 *
 * Every earlier slot is schema-fenced, but a guarded update can legitimately
 * return no rows when one preimage moved. The transport cannot discover that
 * after committing: this final slot rechecks the complete postimage set and
 * deliberately violates the node table's NOT NULL created_at column when it is
 * incomplete or the fence is stale, forcing the native batch to roll every
 * preceding row and projection statement back. The refusal row is built from
 * expected postimage constants rather than a created database row, so the same
 * assertion protects create-only, update-only, and mixed programs even when a
 * stale fence prevented every row mutation.
 *
 * `returnedRows` names a relation holding what the guarded write returned,
 * for {@link buildVerifiedNodeResolvedUpdate}, which asserts in the statement
 * that writes. The rows are then the write's own, and it returned them only
 * under its schema fence, so neither is read again.
 */
export function buildAssertAtomicNodeMutationPostimages(
  tables: Tables,
  creates: readonly AtomicNodePostimageEntry[],
  updates: readonly AtomicNodeResolvedUpdateEntry[],
  timestamp: string,
  schemaFence: SchemaWriteFenceParams,
  returnedRows?: SQL,
): SQL {
  const { nodes, schemaVersions } = tables;
  const rowColumn = (column: AnyColumn): SQL =>
    returnedRows === undefined ?
      sql`${column}`
    : sql`${returnedRows}.${quotedColumn(column)}`;
  const entries = [
    ...creates.map((entry) => atomicNodeCreatePostimage(entry, timestamp)),
    ...updates.map((entry) => atomicNodeUpdatePostimage(entry, timestamp)),
  ];
  const first = entries[0];
  if (first === undefined) return sql`SELECT 1 WHERE FALSE`;
  if (entries.some((entry) => entry.graphId !== schemaFence.graphId)) {
    throw new CompilerInvariantError(
      "An atomic node postimage assertion cannot span graph fences.",
    );
  }
  const expectedByKind = new Map<
    string,
    (
      | Readonly<{
          kind: "create";
          postimage: ReturnType<typeof atomicNodeCreatePostimage>;
        }>
      | Readonly<{
          kind: "update";
          postimage: ReturnType<typeof atomicNodeUpdatePostimage>;
        }>
    )[]
  >();
  for (const entry of creates) {
    const postimage = atomicNodeCreatePostimage(entry, timestamp);
    const expected = expectedByKind.get(postimage.kind) ?? [];
    expected.push({ kind: "create", postimage });
    expectedByKind.set(postimage.kind, expected);
  }
  for (const entry of updates) {
    const postimage = atomicNodeUpdatePostimage(entry, timestamp);
    const expected = expectedByKind.get(postimage.kind) ?? [];
    expected.push({ kind: "update", postimage });
    expectedByKind.set(postimage.kind, expected);
  }
  const expectedKinds = [...expectedByKind].map(([kind, expected]) => {
    const expectedRows = expected.map(
      ({ kind: operation, postimage }) => sql`
        (
          ${rowColumn(nodes.id)} = ${postimage.id}
          AND ${rowColumn(nodes.props)} = ${castBoundValueForColumn(nodes.props, postimage.propsJson)}
          ${
            operation === "update" ?
              sql`AND ${rowColumn(nodes.version)} = ${postimage.version}`
            : sql.empty()
          }
          AND ${rowColumn(nodes.updatedAt)} = ${postimage.updatedAt}
        )
      `,
    );
    return sql`(${rowColumn(nodes.kind)} = ${kind} AND (${sql.join(expectedRows, sql` OR `)}))`;
  });

  // Rows the write itself returned carry its own fence's verdict.
  const staleFenceRefusal =
    returnedRows === undefined ?
      sql`
        NOT EXISTS (
          SELECT 1
          FROM ${schemaVersions}
          WHERE ${schemaVersions.graphId} = ${schemaFence.graphId}
            AND ${schemaVersions.version} = ${schemaFence.expectedVersion}
            AND ${schemaVersions.isActive} = TRUE
        ) OR
      `
    : sql.empty();

  return sql`
    INSERT INTO ${nodes} (${nodeColumnList(nodes)})
    SELECT
      ${first.graphId},
      ${first.kind},
      ${first.id},
      ${castBoundValueForColumn(nodes.props, first.propsJson)},
      ${first.version},
      NULL,
      NULL,
      NULL,
      ${first.updatedAt}
    WHERE ${staleFenceRefusal} (
        SELECT COUNT(*)
        FROM ${returnedRows ?? nodes}
        WHERE ${rowColumn(nodes.graphId)} = ${schemaFence.graphId}
          AND ${rowColumn(nodes.deletedAt)} IS NULL
          AND (${sql.join(expectedKinds, sql` OR `)})
      ) <> ${entries.length}
  `;
}

/**
 * Terminal durable-marker assertion for atomic node projections.
 *
 * A cold backend resolves marker signatures locally, then this statement
 * proves their exact database rows inside the same atomic submission as the
 * node and projection writes. Missing, stale, failed, or unmaterialized
 * evidence deliberately writes a null signature through the marker's own
 * conflict target, forcing a distinct NOT NULL refusal and rolling the
 * complete transport submission back.
 */
export function buildAssertAtomicNodeProjectionEvidence(
  tables: Tables,
  timestamp: string,
  evidence: readonly AtomicContributionEvidence[],
): SQL {
  const { contributionMaterializations } = tables;
  const first = evidence[0];
  if (first === undefined) {
    return sql`SELECT 1 WHERE FALSE`;
  }
  // Deployment-scoped contributions are attested under the deployment
  // marker key while the graph's logical activation remains graph-scoped.
  // One atomic assertion may therefore intentionally contain marker rows
  // from two graph-id namespaces.
  const expectedMarkers = evidence.map(
    (entry) => sql`
      (
        ${contributionMaterializations.graphId} = ${entry.graphId}
        AND ${contributionMaterializations.logicalName} = ${entry.logicalName}
        AND ${contributionMaterializations.owner} = ${entry.owner}
        AND ${contributionMaterializations.tableName} = ${entry.tableName}
        AND ${contributionMaterializations.signature} = ${entry.signature}
      )
    `,
  );

  return sql`
    INSERT INTO ${contributionMaterializations} (
      ${sql.identifier(contributionMaterializations.graphId.name)},
      ${sql.identifier(contributionMaterializations.logicalName.name)},
      ${sql.identifier(contributionMaterializations.owner.name)},
      ${sql.identifier(contributionMaterializations.tableName.name)},
      ${sql.identifier(contributionMaterializations.signature.name)},
      ${sql.identifier(contributionMaterializations.materializedAt.name)},
      ${sql.identifier(contributionMaterializations.lastAttemptedAt.name)},
      ${sql.identifier(contributionMaterializations.lastError.name)}
    )
    SELECT
      ${first.graphId},
      ${first.logicalName},
      ${first.owner},
      ${first.tableName},
      NULL,
      NULL,
      ${castBoundValueForColumn(
        contributionMaterializations.lastAttemptedAt,
        timestamp,
      )},
      NULL
    WHERE (
      SELECT COUNT(*)
      FROM ${contributionMaterializations}
      WHERE (${sql.join(expectedMarkers, sql` OR `)})
        AND ${contributionMaterializations.materializedAt} IS NOT NULL
        AND ${contributionMaterializations.lastError} IS NULL
    ) <> ${evidence.length}
    ON CONFLICT (
      ${sql.identifier(contributionMaterializations.graphId.name)},
      ${sql.identifier(contributionMaterializations.logicalName.name)},
      ${sql.identifier(contributionMaterializations.owner.name)},
      ${sql.identifier(contributionMaterializations.tableName.name)}
    ) DO UPDATE SET
      ${sql.identifier(contributionMaterializations.signature.name)} = NULL
  `;
}

/**
 * The guarded node update, its postimage assertion and its read of the rows
 * as ONE statement: what {@link buildAtomicNodeResolvedUpdateBatch},
 * {@link buildAssertAtomicNodeMutationPostimages} and
 * {@link buildReadAtomicNodeMutationPostimages} do as three, for a program
 * that writes one chunk and nothing else. The first two are the same builders,
 * so the guard and the refusal have one spelling.
 *
 * `undefined` for a dialect that cannot place a write inside a `WITH`
 * ({@link DIALECT_WRITES_IN_CTE}); the program then keeps its statements.
 */
export function buildVerifiedNodeResolvedUpdate(
  tables: Tables,
  dialect: SqlDialect,
  entries: readonly AtomicNodeResolvedUpdateEntry[],
  timestamp: string,
  schemaFence: SchemaWriteFenceParams,
  schemaLockClause: SQL,
): SQL | undefined {
  if (!DIALECT_WRITES_IN_CTE[dialect]) return undefined;
  return verifiedWriteStatement(
    buildAtomicNodeResolvedUpdateBatch(
      tables,
      entries,
      timestamp,
      schemaFence,
      schemaLockClause,
    ),
    buildAssertAtomicNodeMutationPostimages(
      tables,
      [],
      entries,
      timestamp,
      schemaFence,
      VERIFIED_WRITE_ROWS,
    ),
  );
}

/** Reads the asserted rows only while the same schema fence remains current. */
export function buildReadAtomicNodeMutationPostimages(
  tables: Tables,
  graphId: string,
  kind: string,
  ids: readonly string[],
  schemaFence: SchemaWriteFenceParams,
): SQL {
  const { nodes, schemaVersions } = tables;
  return sql`
    SELECT ${nodes}.*
    FROM ${nodes}
    CROSS JOIN ${schemaVersions}
    WHERE ${nodes.graphId} = ${graphId}
      AND ${nodes.kind} = ${kind}
      AND ${nodes.id} IN (${sql.join(
        ids.map((id) => sql`${id}`),
        sql`, `,
      )})
      AND ${schemaVersions.graphId} = ${schemaFence.graphId}
      AND ${schemaVersions.version} = ${schemaFence.expectedVersion}
      AND ${schemaVersions.isActive} = TRUE
  `;
}

/**
 * The relations the set update introduces, by preferred name (see
 * {@link buildUpdateNodeSet}). They are resolved per schema through
 * {@link statementRelationNames}, so a configured table carrying one of these
 * names is never shadowed.
 */
const SET_KEYS = "tg_set_keys";
const SET_SELECTED = "tg_set_selected";
const SET_CANDIDATES = "tg_set_candidates";
const SET_RELATIONS = [SET_KEYS, SET_SELECTED, SET_CANDIDATES] as const;

/** The column aliases of the set update's key CTE. */
const SET_KEY_GRAPH_ID = "tg_set_key_graph_id";
const SET_KEY_KIND = "tg_set_key_kind";
const SET_KEY_ID = "tg_set_key_id";

/**
 * Builds one set-based update over candidate ids selected by the shared query
 * compiler. It is one statement on purpose: the candidates are read in the
 * same snapshot the UPDATE writes from, so the rows selected are the rows
 * written, and a direct call on an autocommit connection is as atomic as one
 * inside a transaction.
 *
 * The graph/kind fences are written as columns of the key subquery, not as
 * constant predicates on the nodes table. A constant `graph_id = ? AND
 * kind = ?` on the nodes table lets PostgreSQL estimate that range from its
 * column statistics, and statistics taken before a bulk load put a large
 * fresh kind at one row: the planner then drives a nested loop from that range
 * and rescans the candidates once per row, which is quadratic (a version
 * join made it cubic). Carried through a `DISTINCT` subquery — which the
 * planner does not flatten, so it cannot fold the constants back onto the
 * nodes table — the same fences reach the nodes table only as join keys. The
 * nodes table then has no range for stale statistics to shrink, and every
 * alternative to keyed lookups has to scan the whole table once. The write
 * phase is therefore bounded by one table scan plus constant work per
 * candidate, and never rescans, while ids are unique within a graph across
 * kinds: a lookup by `(graph_id, id)` checks the kind afterwards, so an id
 * that K other kinds of the graph hold can cost K more index entries. Which side PostgreSQL takes follows its
 * estimate of the candidate count: estimated small, each candidate is looked
 * up by `(graph_id, id)` or the primary key; estimated large — as when the
 * graph and the kind are each in the statistics but never together, so their
 * frequencies are multiplied — the keys are hashed against one sequential
 * scan, even for one actual candidate. The fences themselves are unchanged: a
 * row is written only when its graph, kind and id equal a key's.
 */
export function buildUpdateNodeSet(
  tables: Tables,
  dialect: "sqlite" | "postgres",
  params: CompareAndSetNodeParams | UpdateNodeSetParams,
  timestamp: string,
): SQL {
  const { nodes } = tables;
  const adapter = getDialect(dialect);
  // The patch and the expectations are the shared fragments whose bindings
  // `nodeSetUpdateBindParameterCount` counts (`../../node-set-update-bindings.ts`).
  const patchedProps = toDrizzleSql(
    nodeSetUpdatePatch(
      adapter,
      portableSql.identifier(nodes.props.name),
      params,
    ),
    dialect,
  );
  const propsColumn = portableSql.identifier(nodes.props.name);
  const expectedPredicates =
    params.operation === "compareAndSet" ?
      Object.entries(params.expected).map(([property, expectation]) =>
        toDrizzleSql(
          nodeSetUpdateExpectationPredicate(
            adapter,
            propsColumn,
            property,
            expectation,
          ),
          dialect,
        ),
      )
    : [];
  const expectedPredicate =
    expectedPredicates.length === 0 ?
      sql.empty()
    : sql` AND ${sql.join(expectedPredicates, sql` AND `)}`;

  const relationNames = statementRelationNames(tables, SET_RELATIONS);
  const selected = relationNames[SET_SELECTED];
  // Resolved names are plain lowercase identifiers, emitted unquoted as the
  // candidates alias always was.
  const candidates = portableSql.raw(relationNames[SET_CANDIDATES]);
  const keys = sql.identifier(relationNames[SET_KEYS]);
  const keyGraphId = sql`${keys}.${sql.identifier(SET_KEY_GRAPH_ID)}`;
  const keyKind = sql`${keys}.${sql.identifier(SET_KEY_KIND)}`;
  const keyId = sql`${keys}.${sql.identifier(SET_KEY_ID)}`;
  // The candidate query may project its ids under any collation (a direct
  // port caller writes its own SQL), and that collation would decide both
  // this DISTINCT and the match on the nodes table: SQLite's `NOCASE` would
  // collapse two ids that differ only by case into one key, and a
  // case-insensitive PostgreSQL collation would match a non-candidate twin.
  // The key column's own collation makes both use the primary key's equality.
  const candidateKeyId = adapter.keyText(
    portableSql`${candidates}.${portableSql.identifier(params.candidateIdColumn)}`,
  );
  // The keys are a CTE so that the candidate query is evaluated once on every
  // engine: SQLite codes the version-keyed row-value IN below twice (once to
  // walk the primary key, once to test the whole row value) and would run an
  // inlined candidate query once per coding. PostgreSQL inlines the CTE as the
  // subquery it is, so its plan is unchanged.
  const keysCte = toDrizzleSql(
    adapter.singleEvaluationCte(
      portableSql.identifier(relationNames[SET_KEYS]),
      portableSql`
              SELECT DISTINCT
                CAST(${params.graphId} AS TEXT) AS ${portableSql.identifier(SET_KEY_GRAPH_ID)},
                CAST(${params.kind} AS TEXT) AS ${portableSql.identifier(SET_KEY_KIND)},
                ${candidateKeyId} AS ${portableSql.identifier(SET_KEY_ID)}
              FROM (${params.candidateIds}) AS ${candidates}
            `,
    ),
    dialect,
  );

  // The candidate query is evaluated once, against the statement's snapshot,
  // and yields only ids. Under PostgreSQL READ COMMITTED a target row a
  // concurrent writer changes and commits while this UPDATE waits for its lock
  // is re-checked against the outer conditions only, never against the
  // candidate predicates — so for `updateWhere`, whose `where` / `exists` /
  // `candidates` selectors live in that query, matching on the id alone writes
  // a patch selected from the row's previous state. Pairing each candidate id
  // with the version the snapshot held makes the write conditional on the row
  // being exactly the one the selectors chose: every row write bumps
  // `version` (a tombstone is fenced by `deleted_at IS NULL` below), so a row
  // changed since the snapshot is skipped and absent from the after-images.
  // The re-check follows the row's own version chain, so a row deleted and
  // re-created under the same id — whose version starts again and can equal
  // the snapshot's — is a different row and is never written either.
  //
  // `compareAndSet` keeps the id match. Its candidate query selects by id,
  // which a concurrent write cannot falsify, and its guard is the `expected`
  // predicates above, which the outer UPDATE re-checks on the target row, so a
  // concurrent change to an unrelated property must not fail it.
  const candidateMatch =
    params.operation === "compareAndSet" ?
      sql`
        (${nodes.graphId}, ${nodes.kind}, ${nodes.id}) IN (
                SELECT ${keyGraphId}, ${keyKind}, ${keyId}
                FROM ${keys}
              )
      `
    : sql`
      (${nodes.graphId}, ${nodes.kind}, ${nodes.id}, ${nodes.version}) IN (
              SELECT ${qualifiedColumn(selected, nodes.graphId)}, ${qualifiedColumn(selected, nodes.kind)}, ${qualifiedColumn(selected, nodes.id)}, ${qualifiedColumn(selected, nodes.version)}
              FROM ${keys}
              JOIN ${nodes} AS ${sql.identifier(selected)}
                ON ${qualifiedColumn(selected, nodes.graphId)} = ${keyGraphId}
               AND ${qualifiedColumn(selected, nodes.kind)} = ${keyKind}
               AND ${qualifiedColumn(selected, nodes.id)} = ${keyId}
            )
    `;
  return sql`
    ${keysCte}
    UPDATE ${nodes}
    SET ${quotedColumn(nodes.props)} = ${patchedProps},
        ${quotedColumn(nodes.updatedAt)} = ${timestamp},
        ${quotedColumn(nodes.version)} = ${quotedColumn(nodes.version)} + 1
    WHERE ${nodes.deletedAt} IS NULL
      ${expectedPredicate}
      AND ${candidateMatch}
    RETURNING *
  `;
}

/**
 * Builds a soft DELETE query for a node (sets deleted_at).
 * Uses raw column name in SET clause.
 */
export function buildDeleteNode(
  tables: Tables,
  params: Bindable<DeleteNodeParams>,
  timestamp: string | Placeholder,
): SQL {
  const { nodes } = tables;

  return sql`
    UPDATE ${nodes}
    SET ${quotedColumn(nodes.deletedAt)} = ${timestamp}
    WHERE ${nodes.graphId} = ${params.graphId}
      AND ${nodes.kind} = ${params.kind}
      AND ${nodes.id} = ${params.id}
      AND ${nodes.deletedAt} IS NULL
  `;
}

/**
 * The leading statement of the closed node-delete program: locks the target
 * rows with the delete lock before the delete statement's connected-edge
 * check runs, so that check — a later statement with its own snapshot — sees
 * every edge an endpoint-locked writer committed while this one waited. The
 * schema fence is the statement's first acquisition, preserving the store's
 * lock order (schema fence, then row work). It returns the locked ids;
 * missing and tombstoned ids lock nothing the delete would write.
 */
export function buildLockNodesForAtomicDeleteWithSchemaFence(
  tables: Tables,
  dialect: SqlDialect,
  input: AtomicNodeDeleteBatchInput,
  schemaLockClause: SQL,
  rowLock: RowLockClause,
): SQL {
  const { nodes, schemaVersions } = tables;

  return sql`
    WITH "schema_fence" AS (
      SELECT ${schemaVersions.version}
      FROM ${schemaVersions}
      WHERE ${schemaVersions.graphId} = ${input.schemaFence.graphId}
        AND ${schemaVersions.version} = ${input.schemaFence.expectedVersion}
        AND ${schemaVersions.isActive} = TRUE
      ${schemaLockClause}
    )
    SELECT ${nodes.id}
    FROM ${nodes}
    WHERE ${nodes.graphId} = ${input.graphId}
      AND ${nodes.kind} = ${input.kind}
      AND ${nodes.id} IN (${sql.join(
        input.ids.map((id) => sql`${id}`),
        sql`, `,
      )})
      AND EXISTS (SELECT 1 FROM "schema_fence")
    ORDER BY ${nodeIdLockOrder(dialect)}
    ${rowLock()}
  `;
}

/**
 * Builds a closed, schema-fenced soft delete for claim- and projection-free
 * nodes whose delete behavior is `restrict`.
 *
 * A connected live edge assigns NULL to the NOT NULL props column, aborting
 * the whole native program. Missing and already-tombstoned ids remain no-ops.
 *
 * The check counts edges instead of asking whether one EXISTS. PostgreSQL
 * plans an EXISTS to find a match early, and scans the edge table when it
 * expects many; a node that may be deleted has none, so that scan always runs
 * to the end.
 */
export function buildAtomicNodeDeleteBatchWithSchemaFence(
  tables: Tables,
  input: AtomicNodeDeleteBatchInput,
  timestamp: string,
  schemaLockClause: SQL,
): SQL {
  const { edges, nodes, schemaVersions } = tables;

  return sql`
    WITH "schema_fence" AS (
      SELECT ${schemaVersions.version}
      FROM ${schemaVersions}
      WHERE ${schemaVersions.graphId} = ${input.schemaFence.graphId}
        AND ${schemaVersions.version} = ${input.schemaFence.expectedVersion}
        AND ${schemaVersions.isActive} = TRUE
      ${schemaLockClause}
    )
    UPDATE ${nodes}
    SET ${quotedColumn(nodes.deletedAt)} = ${timestamp},
        ${quotedColumn(nodes.props)} = CASE
          WHEN (
            SELECT COUNT(*)
            FROM ${edges}
            WHERE ${edges.deletedAt} IS NULL
              AND ${edgeAtEitherEndpoint(edges, { graphId: nodes.graphId, kind: nodes.kind, id: nodes.id, idAmong: input.ids })}
          ) > 0 THEN NULL
          ELSE ${nodes.props}
        END
    WHERE ${nodes.graphId} = ${input.graphId}
      AND ${nodes.kind} = ${input.kind}
      AND ${nodes.id} IN (${sql.join(
        input.ids.map((id) => sql`${id}`),
        sql`, `,
      )})
      AND ${nodes.deletedAt} IS NULL
      AND EXISTS (SELECT 1 FROM "schema_fence")
    RETURNING ${nodes.id}
  `;
}

/**
 * The guarded node delete, the release of the claims its rows owned and the
 * schema fence probe as ONE statement, for a delete of one chunk: see
 * {@link fencedDeleteStatement}. It follows the delete lock as a statement of
 * its own, because the connected-edge check needs a snapshot taken after that
 * lock was granted. `undefined` for a dialect that cannot place a write inside
 * a `WITH`.
 */
export function buildFencedNodeDelete(
  tables: Tables,
  dialect: SqlDialect,
  input: AtomicNodeDeleteBatchInput,
  timestamp: string,
  schemaLockClause: SQL,
): SQL | undefined {
  if (!DIALECT_WRITES_IN_CTE[dialect]) return undefined;
  return fencedDeleteStatement(
    buildAtomicNodeDeleteBatchWithSchemaFence(
      tables,
      input,
      timestamp,
      schemaLockClause,
    ),
    buildSchemaFenceProbe(tables, input.schemaFence, schemaLockClause),
    buildAtomicDeletedNodeClaimReleaseWithSchemaFence(
      tables,
      {
        graphId: input.graphId,
        kind: input.kind,
        ids: input.ids,
        timestamp,
      },
      input.schemaFence,
      schemaLockClause,
      FENCED_DELETE_ROWS,
    ),
  );
}

/**
 * Builds a hard DELETE query for a node (permanent removal).
 */
export function buildHardDeleteNode(
  tables: Tables,
  params: Bindable<HardDeleteNodeParams>,
): SQL {
  const { nodes } = tables;

  return sql`
    DELETE FROM ${nodes}
    WHERE ${nodes.graphId} = ${params.graphId}
      AND ${nodes.kind} = ${params.kind}
      AND ${nodes.id} = ${params.id}
  `;
}

/**
 * Builds a hard DELETE for one bind-budget chunk of one kind's nodes, returning
 * the id of every row it removed — the set the batch's sidecar deletes are
 * then scoped to. The kind is part of the key, so an id present only under
 * another kind matches nothing.
 */
export function buildHardDeleteNodesBatch(
  tables: Tables,
  params: HardDeleteNodesBatchParams,
): SQL {
  const { nodes } = tables;

  return sql`
    DELETE FROM ${nodes}
    WHERE ${nodes.graphId} = ${params.graphId}
      AND ${nodes.kind} = ${params.kind}
      AND ${nodes.id} IN (${sql.join(
        params.ids.map((id) => sql`${id}`),
        sql`, `,
      )})
    RETURNING ${nodes.id}
  `;
}
