import { type AnyColumn, type Placeholder, type SQL, sql } from "drizzle-orm";

import { CompilerInvariantError } from "../../../errors";
import { getDialect } from "../../../query/dialect";
import {
  sql as portableSql,
  type SqlFragment,
} from "../../../query/sql-fragment";
import { resolveStampedValidityLowerBound } from "../../../utils/date";
import type { JsonRowColumn } from "../../../utils/json-rows";
import type {
  AtomicNodeBatchEntry,
  AtomicNodeBatchResultMode,
  AtomicNodeDeleteBatchInput,
  AtomicNodePostimageEntry,
  AtomicNodeReplacementEntry,
  AtomicNodeResolvedUpdateEntry,
} from "../../capabilities/atomic-mutation-program";
import {
  statementFormsOf,
  type StatementTarget,
} from "../../capabilities/statement-forms";
import {
  type NodeSetUpdateFragments,
  nodeSetUpdateFragments,
} from "../../node-set-update-bindings";
import type {
  CompareAndSetNodeParams,
  DeleteNodeParams,
  HardDeleteNodeParams,
  HardDeleteNodesBatchParams,
  InsertNodeParams,
  ResolvedNodeUpdateBatchEntry,
  ResolvedNodeUpdateBatchParams,
  SchemaWriteFenceParams,
  SqlDialect,
  UpdateNodeParams,
  UpdateNodeSetParams,
} from "../../types";
import { toDrizzleSql } from "../execution/types";
import type { AtomicContributionEvidence } from "./contribution-evidence";
import { verifiedWriteStatement } from "./fused-program-statements";
import {
  bindIds,
  type BoundIds,
  castBoundValueForColumn,
  codePointOrderKey,
  edgeAtEitherEndpoint,
  everyColumn,
  expectedValidFromPredicate,
  type GivenRows,
  givenRowsQuery,
  isListedId,
  isOneOfIds,
  nodeColumnList,
  qualifiedColumn,
  quotedColumn,
  type RowLockClause,
  rowsOf,
  type SetUpdateInput,
  setUpdateInput,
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

/** The rows a batch insert of nodes writes, for `givenRowsQuery`. */
function givenNodes(
  nodes: Tables["nodes"],
  entries: readonly Pick<AtomicNodePostimageEntry, "params">[],
  timestamp: string,
): GivenRows {
  return {
    table: nodes,
    columns: [
      nodes.graphId,
      nodes.kind,
      nodes.id,
      nodes.props,
      nodes.version,
      nodes.validFrom,
      nodes.validTo,
      nodes.createdAt,
      nodes.updatedAt,
    ],
    rows: () =>
      entries.map((entry) => {
        const postimage = atomicNodeCreatePostimage(entry, timestamp);
        return [
          postimage.graphId,
          postimage.kind,
          postimage.id,
          postimage.propsJson,
          postimage.version,
          postimage.validFrom,
          postimage.validTo,
          postimage.createdAt,
          postimage.updatedAt,
        ];
      }),
  };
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

/** What stands in for a {@link NodeInsertValues} value the shape says is present. */
export type NodeInsertPlaceholders = Readonly<
  Partial<Record<keyof NodeInsertValues, Placeholder | string | number>>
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
    validTo: params.validTo,
    timestamp,
  };
}

/** The columns of the node primary key, as a conflict target names them. */
function nodeIdentityColumns(nodes: Tables["nodes"]): SQL {
  return sql.join(
    [nodes.graphId, nodes.kind, nodes.id].map((column) =>
      sql.identifier(column.name),
    ),
    sql`, `,
  );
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

  return sql`
    INSERT INTO ${nodes} (${columns})
    VALUES (
      ${params.graphId}, ${params.kind}, ${params.id}, ${propsJson},
      1, ${sqlNull(resolveStampedValidityLowerBound(params.validFrom, params.validTo, timestamp))}, ${sqlNull(params.validTo)},
      ${timestamp}, ${timestamp}
    )
    ON CONFLICT (${nodeIdentityColumns(nodes)}) DO NOTHING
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
    ON CONFLICT (${nodeIdentityColumns(nodes)}) DO NOTHING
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
 * Inserts the node once per row of `relation`, which must hold at most one. A
 * node that has the identity already is left as it is, and no row comes back.
 */
export function buildInsertNodeIfAbsentFromRelation(
  tables: Tables,
  values: NodeInsertValues,
  relation: string,
  placeholders?: NodeInsertPlaceholders,
): SQL {
  const { nodes } = tables;
  return sql`
    INSERT INTO ${nodes} (${nodeColumnList(nodes)})
    SELECT
      ${nodeInsertValuesSql(values, placeholders)}
    FROM ${sql.identifier(relation)}
    ON CONFLICT (${nodeIdentityColumns(nodes)}) DO NOTHING
    RETURNING *
  `;
}

/**
 * A node for {@link buildInsertNodesIfAbsentFromRelation}, as a row of its
 * `rows` relation.
 */
export function nodeInsertRow(
  params: InsertNodeParams,
  timestamp: string,
): readonly JsonRowColumn[] {
  const stored = nodeInsertValues(params, timestamp);
  return [
    ["graph_id", stored.graphId],
    ["kind", stored.kind],
    ["id", stored.id],
    ["props", stored.props === undefined ? undefined : { json: stored.props }],
    ["valid_from", stored.lowerBound],
    ["valid_to", stored.validTo],
    ["created_at", stored.timestamp],
    ["updated_at", stored.timestamp],
  ];
}

/**
 * {@link buildInsertNodeIfAbsentFromRelation} for each node of the relation
 * `rows`, in the order every writer of several node rows takes them in.
 */
export function buildInsertNodesIfAbsentFromRelation(
  tables: Tables,
  rows: string,
  relation: string,
): SQL {
  const { nodes } = tables;
  return sql`
    INSERT INTO ${nodes} (${nodeColumnList(nodes)})
    SELECT node.graph_id, node.kind, node.id, node.props, 1,
      node.valid_from, node.valid_to, node.created_at, node.updated_at
    FROM ${sql.identifier(rows)} AS node CROSS JOIN ${sql.identifier(relation)}
    ORDER BY node.kind COLLATE "C", node.id COLLATE "C"
    ON CONFLICT (${nodeIdentityColumns(nodes)}) DO NOTHING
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

/** The rows of a plain batch insert, in the order of `nodeColumnList`. */
function nodeRowsToInsert(
  nodes: Tables["nodes"],
  target: StatementTarget,
  params: readonly InsertNodeParams[],
  timestamp: string,
): SQL {
  const given = givenRowsQuery(
    givenNodes(
      nodes,
      params.map((nodeParams) => ({ params: nodeParams })),
      timestamp,
    ),
    target,
  );
  if (given !== undefined) return given;
  const values = params.map((nodeParams) => {
    const propsJson = JSON.stringify(nodeParams.props);
    return sql`(${nodeParams.graphId}, ${nodeParams.kind}, ${nodeParams.id}, ${propsJson}, 1, ${sqlNull(resolveStampedValidityLowerBound(nodeParams.validFrom, nodeParams.validTo, timestamp))}, ${sqlNull(nodeParams.validTo)}, ${timestamp}, ${timestamp})`;
  });
  return sql`VALUES ${sql.join(values, sql`, `)}`;
}

/**
 * Builds a batched INSERT query for nodes without RETURNING payload.
 */
export function buildInsertNodesBatch(
  tables: Tables,
  target: StatementTarget,
  params: readonly InsertNodeParams[],
  timestamp: string,
): SQL {
  const { nodes } = tables;
  return sql`
    INSERT INTO ${nodes} (${nodeColumnList(nodes)})
    ${nodeRowsToInsert(nodes, target, params, timestamp)}
  `;
}

/**
 * Builds a batched INSERT query for nodes with RETURNING *.
 */
export function buildInsertNodesBatchReturning(
  tables: Tables,
  target: StatementTarget,
  params: readonly InsertNodeParams[],
  timestamp: string,
): SQL {
  const { nodes } = tables;
  return sql`
    INSERT INTO ${nodes} (${nodeColumnList(nodes)})
    ${nodeRowsToInsert(nodes, target, params, timestamp)}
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
  target: StatementTarget,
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
  return sql`
    WITH "schema_fence" AS (
      SELECT ${schemaVersions.version}
      FROM ${schemaVersions}
      WHERE ${schemaVersions.graphId} = ${schemaFence.graphId}
        AND ${schemaVersions.version} = ${schemaFence.expectedVersion}
        AND ${schemaVersions.isActive} = TRUE
      ${schemaLockClause}
    ), "input_rows" (${inputColumnList}) AS (
      ${rowsOf(
        givenNodes(
          nodes,
          params.map((nodeParams) => ({ params: nodeParams })),
          timestamp,
        ),
        target,
      )}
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
  target: StatementTarget,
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
  const resultClause =
    resultMode === "rows" ? sql`RETURNING *` : sql`RETURNING 1 AS "inserted"`;
  const targetAlias = "atomic_node_target";
  const currentVersion = qualifiedColumn(targetAlias, nodes.version);
  const currentValidFrom = qualifiedColumn(targetAlias, nodes.validFrom);
  const currentValidTo = qualifiedColumn(targetAlias, nodes.validTo);
  const currentDeletedAt = qualifiedColumn(targetAlias, nodes.deletedAt);
  const currentUpdatedAt = qualifiedColumn(targetAlias, nodes.updatedAt);
  const excluded = (column: Readonly<{ name: string }>): SQL =>
    sql.raw(`"excluded"."${column.name.replaceAll('"', '""')}"`);
  const resurrection = sql`
    ON CONFLICT (${nodeIdentityColumns(nodes)}) DO UPDATE SET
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
    ON CONFLICT (${nodeIdentityColumns(nodes)}) DO UPDATE SET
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
      ${rowsOf(givenNodes(nodes, entries, timestamp), target)}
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
  target: StatementTarget,
  entries: readonly AtomicNodeBatchEntry[],
  timestamp: string,
  schemaFence: SchemaWriteFenceParams,
  schemaLockClause: SQL,
  resultMode: AtomicNodeBatchResultMode,
  writeGate?: SQL,
): SQL {
  return buildAtomicNodeWriteBatchWithSchemaFence(
    tables,
    target,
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
  target: StatementTarget,
  entries: readonly AtomicNodeReplacementEntry[],
  timestamp: string,
  schemaFence: SchemaWriteFenceParams,
  schemaLockClause: SQL,
  writeGate?: SQL,
): SQL {
  return buildAtomicNodeWriteBatchWithSchemaFence(
    tables,
    target,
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
  placeholders?: Readonly<{
    graphId: Placeholder;
    kind: Placeholder;
    id: Placeholder;
  }>,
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
  ids: BoundIds,
): SQL {
  const { nodes } = tables;

  return sql`
    SELECT * FROM ${nodes}
    WHERE ${nodes.graphId} = ${graphId}
      AND ${nodes.kind} = ${kind}
      AND ${isOneOfIds(nodes.id, ids)}
  `;
}

/**
 * Builds the `getNodes` read, ordered by id and row-locked by `rowLock`, so
 * concurrent lockers of overlapping id sets acquire their locks in one order.
 */
export function buildLockNodes(
  tables: Tables,
  dialect: SqlDialect,
  graphId: string | Placeholder,
  kind: string | Placeholder,
  ids: BoundIds,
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
 * consumes the lock, not the rows. `condition` narrows the rows it locks.
 */
export function buildLockNodeIds(
  tables: Tables,
  dialect: SqlDialect,
  graphId: string,
  kind: string,
  ids: readonly string[],
  rowLock: RowLockClause,
  condition?: SQL,
): SQL {
  const { nodes } = tables;
  return sql`
    SELECT ${nodes.id}
    FROM ${nodes}
    WHERE ${nodes.graphId} = ${graphId}
      AND ${nodes.kind} = ${kind}
      AND ${isListedId(nodes.id, bindIds(ids, dialect))}
      ${condition === undefined ? sql.empty() : sql`AND ${condition}`}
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
      params.clearDeleted ?
        resolveStampedValidityLowerBound(
          params.validFrom,
          params.validTo,
          timestamp,
        )
      : undefined,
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

/** What a precompiled update binds instead of the values of its params. */
export type NodeUpdatePlaceholders = Readonly<
  Partial<
    Record<
      | "props"
      | "timestamp"
      | "lowerBound"
      | "validTo"
      | "graphId"
      | "kind"
      | "id"
      | "expectedValidFrom"
      | "expectedVersion"
      | "expectedProps",
      Placeholder | string | number
    >
  >
>;

/**
 * Builds an UPDATE query for a node.
 * Uses raw column names in SET clause (required by SQL syntax).
 *
 * `admission` names a relation of the statement around it. The update writes
 * nothing when that relation has no row.
 */
export function buildUpdateNode(
  tables: Tables,
  params: UpdateNodeParams,
  timestamp: string,
  placeholders?: NodeUpdatePlaceholders,
  shape: NodeUpdateShape = nodeUpdateShape(params, timestamp),
  admission?: string,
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
        sql`${quotedColumn(nodes.validFrom)} = ${shape.stampedLowerBound === undefined ? sql.raw("NULL") : (placeholders?.lowerBound ?? shape.stampedLowerBound)}`,
        sql`${quotedColumn(nodes.validTo)} = ${shape.validToIsNull ? sql.raw("NULL") : (placeholders?.validTo ?? params.validTo)}`,
      );
      break;
    }
    case "clear": {
      setParts.push(sql`${quotedColumn(nodes.validTo)} = NULL`);
      break;
    }
    case "set": {
      setParts.push(
        sql`${quotedColumn(nodes.validTo)} = ${placeholders?.validTo ?? params.validTo}`,
      );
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
    : placeholders?.expectedValidFrom === undefined ? params.expectedValidFrom
    : sql`${placeholders.expectedValidFrom}`,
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
          castBoundValueForColumn(
            nodes.props,
            placeholders?.expectedProps ?? params.expectedProps,
          )
        : undefined,
    }).map((comparison) => sql` AND ${comparison}`),
  );

  const admitted =
    admission === undefined ?
      sql.empty()
    : sql` AND EXISTS (SELECT 1 FROM ${sql.identifier(admission)})`;

  if (shape.validToLeg === "resurrection") {
    return sql`
      UPDATE ${nodes}
      SET ${setClause}
      WHERE ${nodes.graphId} = ${placeholders?.graphId ?? params.graphId}
        AND ${nodes.kind} = ${placeholders?.kind ?? params.kind}
        AND ${nodes.id} = ${placeholders?.id ?? params.id}${expectedValidFrom}${expectedRow}
        AND ${nodes.deletedAt} IS NOT NULL${admitted}
      RETURNING *
    `;
  }

  return sql`
    UPDATE ${nodes}
    SET ${setClause}
    WHERE ${nodes.graphId} = ${placeholders?.graphId ?? params.graphId}
      AND ${nodes.kind} = ${placeholders?.kind ?? params.kind}
      AND ${nodes.id} = ${placeholders?.id ?? params.id}${expectedValidFrom}${expectedRow}
      AND ${nodes.deletedAt} IS NULL${admitted}
    RETURNING *
  `;
}

/** The bound relation a node update reads its members from. */
type NodeUpdateInput = SetUpdateInput &
  Readonly<{
    id: SQL;
    /** The props the member's row is about to hold. */
    props: SQL;
    /** What the member's row held when the update was planned. */
    preimage: Readonly<{ version: SQL; props: SQL }>;
    /**
     * Stated when any member restores a soft-deleted row: whether this one
     * does (1 or 0), and the window its row then gets.
     */
    restore?: Readonly<{ restores: SQL; validFrom: SQL; validTo: SQL }>;
  }>;

/**
 * Binds each member of a node update: its id, the props it is about to hold,
 * and the version and stored props it was planned from.
 */
function nodeUpdateInput(
  nodes: Tables["nodes"],
  name: string,
  target: Readonly<{ graphId: string; kind: string }>,
  entries: readonly Pick<
    ResolvedNodeUpdateBatchEntry,
    "id" | "props" | "expectedVersion" | "expectedProps" | "restoredWindow"
  >[],
): NodeUpdateInput {
  const restoresRows = entries.some(
    (entry) => entry.restoredWindow !== undefined,
  );
  const input = setUpdateInput(
    nodes,
    name,
    target,
    [
      "id",
      "props",
      "expected_version",
      "expected_props",
      ...(restoresRows ? ["restores", "valid_from", "valid_to"] : []),
    ],
    entries.map((entry) => [
      castBoundValueForColumn(nodes.id, entry.id),
      castBoundValueForColumn(nodes.props, JSON.stringify(entry.props)),
      castBoundValueForColumn(nodes.version, entry.expectedVersion),
      castBoundValueForColumn(nodes.props, entry.expectedProps),
      ...(restoresRows ?
        [
          castBoundValueForColumn(
            nodes.version,
            entry.restoredWindow === undefined ? 0 : 1,
          ),
          castBoundValueForColumn(
            nodes.validFrom,
            sqlNull(entry.restoredWindow?.validFrom),
          ),
          castBoundValueForColumn(
            nodes.validTo,
            sqlNull(entry.restoredWindow?.validTo),
          ),
        ]
      : []),
    ]),
  );
  return {
    ...input,
    id: input.column("id"),
    props: input.column("props"),
    preimage: {
      version: input.column("expected_version"),
      props: input.column("expected_props"),
    },
    ...(restoresRows ?
      {
        restore: {
          restores: input.column("restores"),
          validFrom: input.column("valid_from"),
          validTo: input.column("valid_to"),
        },
      }
    : {}),
  };
}

/**
 * Whether the row is in the state its member is written from: deleted for a
 * member that restores it, live for every other. The comparison is made on each
 * row found by key; PostgreSQL has no estimate of it that could lead it to
 * another index.
 */
function holdsExpectedLiveness(
  nodes: Tables["nodes"],
  input: NodeUpdateInput,
): SQL {
  return input.restore === undefined ?
      sql`${nodes.deletedAt} IS NULL`
    : sql`CASE WHEN ${nodes.deletedAt} IS NULL THEN 0 ELSE 1 END = ${input.restore.restores}`;
}

/** What a restoring update also sets: the window, and the row live again. */
function restoredColumns(
  nodes: Tables["nodes"],
  { restore }: NodeUpdateInput,
): SQL {
  if (restore === undefined) return sql.empty();
  return sql`
    ,
            ${quotedColumn(nodes.validFrom)} = CASE WHEN ${restore.restores} = 1 THEN ${restore.validFrom} ELSE ${nodes.validFrom} END,
            ${quotedColumn(nodes.validTo)} = CASE WHEN ${restore.restores} = 1 THEN ${restore.validTo} ELSE ${nodes.validTo} END,
            ${quotedColumn(nodes.deletedAt)} = NULL
  `;
}

/**
 * Writes the members of `input` whose rows are live, or deleted where the
 * member restores it, and still hold their preimage. Both are compared on the
 * UPDATE's own target row, so a row the statement waited for is compared again
 * when the wait ends.
 */
function updateNodesFromInput(
  nodes: Tables["nodes"],
  input: NodeUpdateInput,
  timestamp: string,
  admitted: SQL,
): SQL {
  return sql`
    UPDATE ${nodes}
    SET ${quotedColumn(nodes.props)} = ${input.props},
        ${quotedColumn(nodes.updatedAt)} = ${timestamp},
        ${quotedColumn(nodes.version)} = ${nodes.version} + ${sql.raw(String(NODE_VERSION_INCREMENT))}${restoredColumns(nodes, input)}
    FROM ${input.relation}
    WHERE ${input.matchesRow}
      AND ${holdsExpectedLiveness(nodes, input)}
      AND ${nodePreimagePredicate(nodeRowPreimageOperands(nodes), input.preimage)}
      AND ${admitted}
    RETURNING ${everyColumn(nodes)}
  `;
}

/** The parts of one guarded node update, for a statement to assemble. */
type GuardedNodeUpdate = Readonly<{
  first: AtomicNodeResolvedUpdateEntry;
  input: NodeUpdateInput;
  /** Defines the relations `update` reads, in order. */
  relations: readonly SQL[];
  /** The `UPDATE … RETURNING *`. */
  update: SQL;
}>;

function guardedNodeUpdate(
  tables: Tables,
  entries: readonly AtomicNodeResolvedUpdateEntry[],
  timestamp: string,
  schemaFence: SchemaWriteFenceParams,
  schemaLockClause: SQL,
): GuardedNodeUpdate | undefined {
  const { nodes, schemaVersions } = tables;
  const first = entries[0];
  if (first === undefined) return undefined;
  const input = nodeUpdateInput(nodes, "expected_preimages", first, entries);
  const rowPreimage = nodeRowPreimageOperands(nodes);
  const fence = sql`
    "schema_fence" AS (
          SELECT ${schemaVersions.version}
          FROM ${schemaVersions}
          WHERE ${schemaVersions.graphId} = ${schemaFence.graphId}
            AND ${schemaVersions.version} = ${schemaFence.expectedVersion}
            AND ${schemaVersions.isActive} = TRUE
          ${schemaLockClause}
        )
  `;
  const everyMemberHolds = sql`
    (
            SELECT COUNT(*)
            FROM ${input.relation}
            CROSS JOIN "schema_fence"
            WHERE (
              SELECT COUNT(*)
              FROM ${nodes}
              WHERE ${nodes.graphId} = ${first.graphId}
                AND ${nodes.kind} = ${first.kind}
                AND ${nodes.id} = ${input.id}
                AND ${nodes.deletedAt} IS NULL
                AND ${nodePreimagePredicate(rowPreimage, input.preimage)}
            ) = 1
          ) = ${entries.length}
  `;
  const update = updateNodesFromInput(
    nodes,
    input,
    timestamp,
    everyMemberHolds,
  );
  return { first, input, relations: [input.definition, fence], update };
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
  const guarded = guardedNodeUpdate(
    tables,
    entries,
    timestamp,
    schemaFence,
    schemaLockClause,
  );
  if (guarded === undefined) return sql`SELECT 1 WHERE FALSE`;
  return sql`WITH ${sql.join([...guarded.relations], sql`, `)} ${guarded.update}`;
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
function nodeRowPreimageOperands(nodes: Tables["nodes"]): NodePreimageOperands {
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
 *
 * `rowLock` holds the complete version-eligible set before the count gate
 * admits any update. Without it a writer that commits while the UPDATE waits
 * takes its row out of the update alone; the caller refuses a partial result.
 */
export function buildResolvedNodeUpdateBatch(
  tables: Tables,
  params: ResolvedNodeUpdateBatchParams,
  timestamp: string,
  rowLock?: RowLockClause,
): SQL {
  const entries = params.entries;
  const first = entries[0];
  if (first === undefined) return sql`SELECT 1 WHERE FALSE`;
  const { nodes } = tables;
  const input = nodeUpdateInput(nodes, "expected_updates", first, entries);
  const eligible = sql.identifier("eligible_updates");
  const id = sql.identifier("id");
  return sql`
    WITH ${input.definition},
    ${eligible} (${id}) AS (
      SELECT ${nodes.id}
      FROM ${nodes}
      JOIN ${input.relation}
        ON ${input.matchesRow}
       AND ${nodePreimagePredicate(nodeRowPreimageOperands(nodes), input.preimage)}
      WHERE ${holdsExpectedLiveness(nodes, input)}
      ORDER BY ${nodes.id}
      ${rowLock?.() ?? sql.empty()}
    )
    ${updateNodesFromInput(
      nodes,
      input,
      timestamp,
      sql`(SELECT COUNT(*) FROM ${eligible}) = ${entries.length}`,
    )}
  `;
}

/** What a node a write names has to hold after it. */
type NodePostimage = Readonly<{
  graphId: string;
  kind: string;
  id: string;
  propsJson: string;
  /** Not asserted when absent. */
  version: number | undefined;
  updatedAt: string;
}>;

/**
 * `postimages` as a query of one row each. The assertion joins the table to
 * it: spelled as one condition per node, PostgreSQL takes longer to plan the
 * assertion than to run the write it checks.
 *
 * Every value the rows have in common is a column here too, not a constant
 * compared with the table. PostgreSQL expects a timestamp that was just written
 * to match one row, would start from it, and read this whole relation again for
 * each row it finds.
 */
function nodePostimageRows(
  nodes: Tables["nodes"],
  target: StatementTarget,
  postimages: readonly NodePostimage[],
): Readonly<{ columns: SQL; query: SQL }> {
  const columns = [
    nodes.graphId,
    nodes.kind,
    nodes.id,
    nodes.props,
    nodes.version,
    nodes.updatedAt,
  ] as const;
  const rows = postimages.map(
    ({ graphId, kind, id, propsJson, version, updatedAt }) =>
      [graphId, kind, id, propsJson, version, updatedAt] as const,
  );
  return {
    columns: sql.join(
      columns.map((column) => quotedColumn(column)),
      sql`, `,
    ),
    query: rowsOf({ table: nodes, columns, rows: () => rows }, target),
  };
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
 * {@link buildVerifiedNodeResolvedUpdate} makes the same assertion inside the
 * statement that writes.
 */
export function buildAssertAtomicNodeMutationPostimages(
  tables: Tables,
  target: StatementTarget,
  creates: readonly AtomicNodePostimageEntry[],
  updates: readonly AtomicNodeResolvedUpdateEntry[],
  timestamp: string,
  schemaFence: SchemaWriteFenceParams,
): SQL {
  const { nodes, schemaVersions } = tables;
  const entries: readonly NodePostimage[] = [
    // A create may have revived a tombstone, whose version it does not know.
    ...creates.map((entry) => ({
      ...atomicNodeCreatePostimage(entry, timestamp),
      version: undefined,
    })),
    ...updates.map((entry) => atomicNodeUpdatePostimage(entry, timestamp)),
  ];
  const first = entries[0];
  if (first === undefined) return sql`SELECT 1 WHERE FALSE`;
  if (entries.some((entry) => entry.graphId !== schemaFence.graphId)) {
    throw new CompilerInvariantError(
      "An atomic node postimage assertion cannot span graph fences.",
    );
  }
  const expected = sql`${sql.identifier("expected_postimages")}`;
  const expectedColumn = (column: AnyColumn): SQL =>
    sql`${expected}.${quotedColumn(column)}`;
  const expectedRows = nodePostimageRows(nodes, target, entries);

  return refuseIncompleteNodeWrite(
    nodes,
    first,
    timestamp,
    sql`
      NOT EXISTS (
        SELECT 1
        FROM ${schemaVersions}
        WHERE ${schemaVersions.graphId} = ${schemaFence.graphId}
          AND ${schemaVersions.version} = ${schemaFence.expectedVersion}
          AND ${schemaVersions.isActive} = TRUE
      ) OR (
        WITH ${expected} (${expectedRows.columns}) AS MATERIALIZED (
          ${expectedRows.query}
        )
        SELECT COUNT(*)
        FROM ${nodes}
        JOIN ${expected}
          ON ${nodes.graphId} = ${expectedColumn(nodes.graphId)}
         AND ${nodes.kind} = ${expectedColumn(nodes.kind)}
         AND ${nodes.id} = ${expectedColumn(nodes.id)}
        WHERE ${nodes.deletedAt} IS NULL
          AND ${nodes.props} = ${expectedColumn(nodes.props)}
          AND (${expectedColumn(nodes.version)} IS NULL OR ${nodes.version} = ${expectedColumn(nodes.version)})
          AND ${nodes.updatedAt} = ${expectedColumn(nodes.updatedAt)}
      ) <> ${entries.length}
    `,
  );
}

/**
 * Raises, and so rolls the submission back, when `incomplete` holds: inserts a
 * row whose `created_at` is null, which the column refuses. The row names the
 * write's first member and carries no document.
 */
function refuseIncompleteNodeWrite(
  nodes: Tables["nodes"],
  member: Readonly<{ graphId: string; kind: string; id: string }>,
  timestamp: string,
  incomplete: SQL,
): SQL {
  return sql`
    INSERT INTO ${nodes} (${nodeColumnList(nodes)})
    SELECT
      ${member.graphId},
      ${member.kind},
      ${member.id},
      ${castBoundValueForColumn(nodes.props, "{}")},
      ${sql.raw(String(INITIAL_NODE_VERSION))},
      NULL,
      NULL,
      NULL,
      ${timestamp}
    WHERE ${incomplete}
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
 * that writes one chunk and nothing else. The guard and the refusal keep one
 * spelling each ({@link guardedNodeUpdate}, {@link refuseIncompleteNodeWrite}).
 * The assertion compares the rows the write returned, which it returned only
 * under its schema fence, with the input relation it wrote them from, so each
 * document is bound once.
 *
 * `undefined` for a dialect that cannot place a write inside a `WITH`
 * ({@link StatementTarget}); the program then keeps its statements.
 */
export function buildVerifiedNodeResolvedUpdate(
  tables: Tables,
  target: StatementTarget,
  entries: readonly AtomicNodeResolvedUpdateEntry[],
  timestamp: string,
  schemaFence: SchemaWriteFenceParams,
  schemaLockClause: SQL,
): SQL | undefined {
  if (!statementFormsOf(target).writesInWith) return undefined;
  const { nodes } = tables;
  const guarded = guardedNodeUpdate(
    tables,
    entries,
    timestamp,
    schemaFence,
    schemaLockClause,
  );
  if (guarded === undefined) return undefined;
  const { first, input, relations, update } = guarded;
  return verifiedWriteStatement(tables, relations, update, (writtenRows) => {
    const written = (column: AnyColumn): SQL =>
      sql`${writtenRows}.${quotedColumn(column)}`;
    return refuseIncompleteNodeWrite(
      nodes,
      first,
      timestamp,
      sql`
        (
          SELECT COUNT(*)
          FROM ${writtenRows}
          JOIN ${input.relation} ON ${written(nodes.id)} = ${input.id}
          WHERE ${written(nodes.graphId)} = ${first.graphId}
            AND ${written(nodes.kind)} = ${first.kind}
            AND ${written(nodes.deletedAt)} IS NULL
            AND ${written(nodes.props)} = ${input.props}
            AND ${written(nodes.version)} = ${input.preimage.version} + ${sql.raw(String(NODE_VERSION_INCREMENT))}
            AND ${written(nodes.updatedAt)} = ${timestamp}
        ) <> ${entries.length}
      `,
    );
  });
}

/** Reads the asserted rows only while the same schema fence remains current. */
export function buildReadAtomicNodeMutationPostimages(
  tables: Tables,
  target: StatementTarget,
  graphId: string,
  kind: string,
  ids: readonly string[],
  schemaFence: SchemaWriteFenceParams,
): SQL {
  const { dialect } = statementFormsOf(target);
  const { nodes, schemaVersions } = tables;
  return sql`
    SELECT ${nodes}.*
    FROM ${nodes}
    CROSS JOIN ${schemaVersions}
    WHERE ${nodes.graphId} = ${graphId}
      AND ${nodes.kind} = ${kind}
      AND ${isOneOfIds(nodes.id, bindIds(ids, dialect))}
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
  dialect: SqlDialect,
  params: CompareAndSetNodeParams | UpdateNodeSetParams,
  timestamp: string,
): SQL {
  return buildNodeSetUpdateStatement(
    tables,
    dialect,
    params,
    nodeSetUpdateFragmentsFor(tables, dialect, params),
    timestamp,
  );
}

/** The parts of a set update that vary with its request, on these tables. */
export function nodeSetUpdateFragmentsFor(
  tables: Tables,
  dialect: SqlDialect,
  params: CompareAndSetNodeParams | UpdateNodeSetParams,
): NodeSetUpdateFragments {
  // The fragments whose bindings `nodeSetUpdateBindParameterCount` counts.
  return nodeSetUpdateFragments(
    getDialect(dialect),
    portableSql.identifier(tables.nodes.props.name),
    params,
  );
}

type NodeSetSelection = Pick<UpdateNodeSetParams, "candidateIdColumn"> &
  Pick<CompareAndSetNodeParams | UpdateNodeSetParams, "operation"> &
  Readonly<Record<"graphId" | "kind", string | SqlFragment>>;

/**
 * The rows a set update writes: the `WITH` clause its predicate reads, and that
 * predicate on the nodes table (see {@link buildUpdateNodeSet}).
 */
function nodeSetSelection(
  tables: Tables,
  dialect: SqlDialect,
  params: NodeSetSelection,
  fragments: NodeSetUpdateFragments,
): Readonly<{ keysCte: SQL; selects: SQL }> {
  const { nodes } = tables;
  const adapter = getDialect(dialect);
  const expectedPredicate =
    fragments.expectations === undefined ?
      sql.empty()
    : sql` AND ${toDrizzleSql(fragments.expectations, dialect)}`;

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
              FROM (${fragments.candidateIds}) AS ${candidates}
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
  return {
    keysCte,
    selects: sql`
      ${nodes.deletedAt} IS NULL
            ${expectedPredicate}
            AND ${candidateMatch}
    `,
  };
}

/** The set update around its request's fragments (see {@link buildUpdateNodeSet}). */
export function buildNodeSetUpdateStatement(
  tables: Tables,
  dialect: SqlDialect,
  params: NodeSetSelection,
  fragments: NodeSetUpdateFragments,
  timestamp: string | Placeholder,
): SQL {
  const { nodes } = tables;
  const { keysCte, selects } = nodeSetSelection(
    tables,
    dialect,
    params,
    fragments,
  );
  return sql`
    ${keysCte}
    UPDATE ${nodes}
    SET ${quotedColumn(nodes.props)} = ${toDrizzleSql(fragments.patchedProps, dialect)},
        ${quotedColumn(nodes.updatedAt)} = ${timestamp},
        ${quotedColumn(nodes.version)} = ${quotedColumn(nodes.version)} + 1
    WHERE ${selects}
    RETURNING *
  `;
}

/** The columns a {@link buildCompareAndSetRead} adds to the row it finds. */
export const COMPARE_AND_SET_FENCE_MATCHED = "tg_fence_matched";
export const COMPARE_AND_SET_PATCHED_PROPS = "tg_patched_props";

/**
 * Reads the row a compare-and-set would write and the props it would give it,
 * locking nothing. The statement always returns one row, whose node columns are
 * NULL when no row meets the expectations, and which says whether the schema
 * fence holds.
 */
export function buildCompareAndSetRead(
  tables: Tables,
  dialect: SqlDialect,
  params: NodeSetSelection,
  fragments: NodeSetUpdateFragments,
  schemaFence: Readonly<
    Record<keyof SchemaWriteFenceParams, number | string | Placeholder>
  >,
): SQL {
  const { nodes, schemaVersions } = tables;
  const { keysCte, selects } = nodeSetSelection(
    tables,
    dialect,
    params,
    fragments,
  );
  const found = sql.identifier(
    statementRelationNames(tables, ["tg_found_node"]).tg_found_node,
  );
  return sql`
    ${keysCte}
    SELECT ${found}.*, EXISTS (
      SELECT 1 FROM ${schemaVersions}
      WHERE ${schemaVersions.graphId} = ${schemaFence.graphId}
        AND ${schemaVersions.version} = ${schemaFence.expectedVersion}
        AND ${schemaVersions.isActive} = TRUE
    ) AS ${sql.identifier(COMPARE_AND_SET_FENCE_MATCHED)}
    FROM (SELECT 1) AS attempt
    LEFT JOIN (
      SELECT ${nodes}.*, ${toDrizzleSql(fragments.patchedProps, dialect)}
        AS ${sql.identifier(COMPARE_AND_SET_PATCHED_PROPS)}
      FROM ${nodes}
      WHERE ${selects}
    ) AS ${found} ON TRUE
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
 * Locks one kind's node rows by id under the schema fence, returning the locked
 * ids: the leading statement of a program whose later statements write them.
 * The schema fence is the statement's first acquisition, preserving the store's
 * lock order (schema fence, then row work). An id with no row locks nothing.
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
 * It checks and deletes from one snapshot, so it is for an engine whose writers
 * run one at a time or whose node locks also cover a missing row. An engine with
 * row locks runs `node-delete-program.ts`.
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
