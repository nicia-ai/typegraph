import {
  type AnyColumn,
  getTableColumns,
  getTableName,
  type Placeholder,
  type SQL,
  sql,
} from "drizzle-orm";

import { CompilerInvariantError } from "../../../errors";
import { sql as portableSql } from "../../../query/sql-fragment";
import { compareCodePoints } from "../../../utils/compare";
import {
  resolveStampedValidityLowerBound,
  resolveStatedValidityLowerBound,
} from "../../../utils/date";
import { ENDPOINT_LOCK_REFUSAL } from "../../../utils/sql-errors";
import type {
  AtomicEdgeConvergenceEntry,
  AtomicEdgeDeleteBatchInput,
  AtomicEdgeResolvedUpdateEntry,
} from "../../capabilities/atomic-mutation-program";
import {
  compareNodeRowLockTargets,
  type NodeRowLockTarget,
  sortUniqueNodeRowLockTargets,
} from "../../capabilities/node-row-lock-plan";
import type {
  CountEdgesAtEndpointParams,
  DeleteEdgesBatchParams,
  EdgeConvergenceMatch,
  EdgeExistsBetweenParams,
  EdgeRow,
  FindEdgesConnectedToNodesParams,
  FindEdgesConnectedToParams,
  InsertEdgeParams,
  SchemaWriteFenceParams,
  SqlDialect,
  UpdateEdgeParams,
  UpdateEdgePropsBatchParams,
} from "../../types";
import { rowPropsToJsonText } from "../../types";
import {
  DIALECT_WRITES_IN_CTE,
  fencedDeleteStatement,
  verifiedWriteStatement,
} from "./fused-program-statements";
import { buildSchemaFenceProbe } from "./schema";
import {
  bindIds,
  type BoundIds,
  castBoundValueForColumn,
  codePointOrderKey,
  edgeAtEitherEndpoint,
  edgeColumnList,
  expectedValidFromPredicate,
  isOneOfIds,
  qualifiedColumn,
  quotedColumn,
  quotedTableName,
  type RowLockClause,
  sqlNull,
  type Tables,
} from "./shared";
import { statementRelationNames } from "./statement-relation-names";
import { type Bindable } from "./statement-templates";

// EdgeRow follows the public no-null convention, while the SQL predicate's
// three-state input uses null to mean "assert the stored column is SQL NULL."
// eslint-disable-next-line unicorn/no-null
const EXPECTED_SQL_NULL = null;

/**
 * Inputs for the dialect-specific edge convergence statement.
 *
 * `matchOn` is deliberately a call-level key: it is validated against the
 * edge schema by the store before it reaches this backend seam. The statement
 * still treats absent properties distinctly from JSON `null`, matching the
 * store's own-property comparison.
 */
export type ConvergeEdgeCreateParams = Readonly<{
  params: InsertEdgeParams;
  match: EdgeConvergenceMatch;
  timestamp: string;
  schemaFence?: SchemaWriteFenceParams;
  schemaLockClause?: SQL;
}>;

export type AtomicConvergeEdgesParams = Readonly<{
  entries: readonly AtomicEdgeConvergenceEntry[];
  timestamp: string;
  schemaFence: SchemaWriteFenceParams;
  schemaLockClause: SQL;
}>;

function atomicEdgeCreatePostimage(
  params: InsertEdgeParams,
  timestamp: string,
) {
  return {
    graphId: params.graphId,
    id: params.id,
    kind: params.kind,
    fromKind: params.fromKind,
    fromId: params.fromId,
    toKind: params.toKind,
    toId: params.toId,
    propsJson: JSON.stringify(params.props),
    matchIdentityName: params.matchIdentity?.name,
    matchIdentityKey: params.matchIdentity?.key,
    // The temporal inventory requires the owner and its input on one line.
    // prettier-ignore
    storedLowerBound: resolveStampedValidityLowerBound(params.validFrom, params.validTo, timestamp),
    storedUpperBound: params.validTo,
    createdAt: timestamp,
    updatedAt: timestamp,
  } as const;
}

function atomicEdgeUpdatePostimage(
  entry: AtomicEdgeResolvedUpdateEntry,
  timestamp: string,
) {
  const existing = entry.existing;
  return {
    graphId: existing.graph_id,
    id: existing.id,
    kind: existing.kind,
    fromKind: existing.from_kind,
    fromId: existing.from_id,
    toKind: existing.to_kind,
    toId: existing.to_id,
    matchIdentityName: existing.match_identity_name,
    matchIdentityKey: existing.match_identity_key,
    storedLowerBound: existing.valid_from,
    storedUpperBound: existing.valid_to,
    createdAt: existing.created_at,
    updatedAt: timestamp,
  } as const;
}

/**
 * The aliases an endpoint-guarded statement reads its source and target node
 * rows under — the rows its endpoint lock names.
 */
const LIVE_ENDPOINT_ALIASES = ["from_node", "to_node"] as const;

/**
 * The endpoint aliases in the order a single-edge statement locks them.
 * PostgreSQL acquires a `FOR KEY SHARE OF a, b` clause's row locks in the
 * order the clause names them, so naming them in (kind, id) code-point order
 * — the order every node-delete lock statement takes its rows in — keeps the
 * write from holding one endpoint while it waits on a delete that holds the
 * other and waits on it.
 */
export function liveEndpointLockOrder(
  params: Pick<InsertEdgeParams, "fromKind" | "fromId" | "toKind" | "toId">,
): readonly string[] {
  return (
      compareNodeRowLockTargets(
        { kind: params.fromKind, id: params.fromId },
        { kind: params.toKind, id: params.toId },
      ) <= 0
    ) ?
      LIVE_ENDPOINT_ALIASES
    : ["to_node", "from_node"];
}

/**
 * Whether the dialect acquires per-row locks on edge endpoints, and so must
 * deduplicate and globally sort batch endpoints in `(kind, id)` code-point
 * order before locking them. SQLite admits one writer at a time and has no
 * row locks, so its batch edge SQL stays unchanged without endpoint CTEs.
 */
const DIALECT_LOCKS_BATCH_ENDPOINTS = {
  postgres: true,
  sqlite: false,
} satisfies Record<SqlDialect, boolean>;

type OrderedBatchEndpoints =
  | Readonly<{
      singleGraphId: true;
      count: number;
      kindsArray: string;
      idsArray: string;
    }>
  | Readonly<{
      singleGraphId: false;
      count: number;
      graphIdsArray: string;
      kindsArray: string;
      idsArray: string;
    }>;

/**
 * Encodes a string array as a standard double-quoted PostgreSQL `text[]`
 * literal so every PostgreSQL driver (PGlite, `node-postgres`, `postgres.js`
 * prepared and unnamed, `neon-http`) binds it uniformly as one text parameter
 * cast to `text[]`.
 */
function formatPgTextArray(values: readonly string[]): string {
  return `{${values
    .map(
      (value) =>
        `"${value.replaceAll("\\", "\\\\").replaceAll('"', String.raw`\"`)}"`,
    )
    .join(",")}}`;
}

/**
 * Deduplicates and globally sorts every source and target endpoint of a batch
 * in JS using {@link sortUniqueNodeRowLockTargets} /
 * {@link compareNodeRowLockTargets} — exact `(kind, id)` code-point order
 * matching PostgreSQL `COLLATE "C"` byte order, with zero SQL `UNION` or
 * `ORDER BY` sort overhead.
 */
function resolveOrderedBatchEndpoints(
  rows: readonly Pick<
    InsertEdgeParams,
    "graphId" | "fromKind" | "fromId" | "toKind" | "toId"
  >[],
  schemaFenceGraphId: string,
): OrderedBatchEndpoints {
  const singleGraphId = rows.every((row) => row.graphId === schemaFenceGraphId);
  if (singleGraphId) {
    const rawTargets: NodeRowLockTarget[] = [];
    for (const row of rows) {
      rawTargets.push(
        { kind: row.fromKind, id: row.fromId },
        { kind: row.toKind, id: row.toId },
      );
    }
    const ordered = sortUniqueNodeRowLockTargets(rawTargets);
    return {
      singleGraphId: true,
      count: ordered.length,
      kindsArray: formatPgTextArray(ordered.map((target) => target.kind)),
      idsArray: formatPgTextArray(ordered.map((target) => target.id)),
    };
  }

  const byGraph = new Map<string, NodeRowLockTarget[]>();
  for (const row of rows) {
    let list = byGraph.get(row.graphId);
    if (list === undefined) {
      list = [];
      byGraph.set(row.graphId, list);
    }
    list.push(
      { kind: row.fromKind, id: row.fromId },
      { kind: row.toKind, id: row.toId },
    );
  }
  const graphIds: string[] = [];
  const kinds: string[] = [];
  const ids: string[] = [];
  for (const graphId of [...byGraph.keys()].toSorted((left, right) =>
    compareCodePoints(left, right),
  )) {
    const ordered = sortUniqueNodeRowLockTargets(byGraph.get(graphId) ?? []);
    for (const target of ordered) {
      graphIds.push(graphId);
      kinds.push(target.kind);
      ids.push(target.id);
    }
  }
  return {
    singleGraphId: false,
    count: ids.length,
    graphIdsArray: formatPgTextArray(graphIds),
    kindsArray: formatPgTextArray(kinds),
    idsArray: formatPgTextArray(ids),
  };
}

/**
 * CTE that locks every distinct batch endpoint in the exact JS-sorted
 * `(kind, id)` code-point sequence supplied via `unnest(...) WITH ORDINALITY`.
 *
 * Lock-acquisition order is structurally guaranteed, not plan-dependent:
 * 1. The `LATERAL` subquery carries `FOR KEY SHARE OF "endpoint"` (`rowMarks`),
 *    so PostgreSQL's `is_simple_subquery()` refuses to pull it up.
 * 2. Because the non-pulled-up subquery has lateral references to both
 *    `"schema_fence"` and `"ek"`, only a parameterized `Nested Loop` driven by
 *    `("schema_fence" CROSS JOIN "ek")` can evaluate it — Hash Join and Merge
 *    Join cannot satisfy lateral `PARAM_EXEC` dependencies, and `rowMarks` /
 *    `INSERT` mark the query `PROPARALLEL_UNSAFE`.
 * 3. `unnest(...) WITH ORDINALITY` emits array elements in strict subscript
 *    order `1..K`, `"schema_fence"` yields at most 1 row (locked `FOR SHARE`
 *    first), and each lateral invocation looks up at most 1 primary-key row
 *    via `Index Scan` + `LockRows` before advancing to key `i + 1`.
 *
 * The `LIMIT` repeats the array length the statement already states, and drops
 * nothing. Without it PostgreSQL estimates ten rows for an array it has not
 * seen and the true length for one it has, so a prepared batch of fewer than
 * ten endpoints always looks cheaper to plan afresh and is replanned on every
 * execution. A `Limit` over the function scan keeps the subscript order.
 */
function buildLockedBatchEndpointsCte(
  tables: Tables,
  endpoints: OrderedBatchEndpoints,
  endpointLock: RowLockClause,
): SQL {
  const { nodes } = tables;
  if (endpoints.singleGraphId) {
    return sql`
      "locked_endpoints" AS MATERIALIZED (
        SELECT
          "locked"."graph_id",
          "locked"."kind",
          "locked"."id"
        FROM "schema_fence"
        CROSS JOIN (
          SELECT "listed"."kind", "listed"."id"
          FROM unnest(
            CAST(${endpoints.kindsArray} AS text[]),
            CAST(${endpoints.idsArray} AS text[])
          ) WITH ORDINALITY AS "listed"("kind", "id", "ord")
          LIMIT ${sql.raw(String(endpoints.count))}
        ) AS "ek"
        CROSS JOIN LATERAL (
          SELECT
            ${qualifiedColumn("endpoint", nodes.graphId)} AS "graph_id",
            ${qualifiedColumn("endpoint", nodes.kind)} AS "kind",
            ${qualifiedColumn("endpoint", nodes.id)} AS "id"
          FROM ${nodes} AS "endpoint"
          WHERE ${qualifiedColumn("endpoint", nodes.graphId)} = "schema_fence"."graph_id"
            AND ${qualifiedColumn("endpoint", nodes.kind)} = "ek"."kind"
            AND ${qualifiedColumn("endpoint", nodes.id)} = "ek"."id"
            AND ${qualifiedColumn("endpoint", nodes.deletedAt)} IS NULL
          ${endpointLock(["endpoint"])}
        ) AS "locked"
      )
    `;
  }
  return sql`
    "locked_endpoints" AS MATERIALIZED (
      SELECT
        "locked"."graph_id",
        "locked"."kind",
        "locked"."id"
      FROM "schema_fence"
      CROSS JOIN (
        SELECT "listed"."graph_id", "listed"."kind", "listed"."id"
        FROM unnest(
          CAST(${endpoints.graphIdsArray} AS text[]),
          CAST(${endpoints.kindsArray} AS text[]),
          CAST(${endpoints.idsArray} AS text[])
        ) WITH ORDINALITY AS "listed"("graph_id", "kind", "id", "ord")
        LIMIT ${sql.raw(String(endpoints.count))}
      ) AS "ek"
      CROSS JOIN LATERAL (
        SELECT
          ${qualifiedColumn("endpoint", nodes.graphId)} AS "graph_id",
          ${qualifiedColumn("endpoint", nodes.kind)} AS "kind",
          ${qualifiedColumn("endpoint", nodes.id)} AS "id"
        FROM ${nodes} AS "endpoint"
        WHERE ${qualifiedColumn("endpoint", nodes.graphId)} = "ek"."graph_id"
          AND ${qualifiedColumn("endpoint", nodes.kind)} = "ek"."kind"
          AND ${qualifiedColumn("endpoint", nodes.id)} = "ek"."id"
          AND ${qualifiedColumn("endpoint", nodes.deletedAt)} IS NULL
          AND "schema_fence"."version" IS NOT NULL
        ${endpointLock(["endpoint"])}
      ) AS "locked"
    )
  `;
}

/**
 * Per-row endpoint liveness predicate against `"locked_endpoints"`. When every
 * distinct endpoint key was locked live (`COUNT(*) = K`), the InitPlan
 * short-circuits per-row probes so valid batches stream straight through; when
 * any endpoint is missing or deleted, the fallback `EXISTS` arms (planned as
 * hashed subplans over `"locked_endpoints"`) preserve exact per-row validity
 * for mixed batches.
 */
function buildLockedBatchEndpointsPredicate(
  edges: Tables["edges"],
  endpointCount: number,
  graphIdRef: SQL,
): SQL {
  return sql`
    (
      (SELECT COUNT(*) FROM "locked_endpoints") = ${sql.raw(String(endpointCount))}
      OR (
        EXISTS (
          SELECT 1
          FROM "locked_endpoints" AS "from_node"
          WHERE "from_node"."graph_id" = ${graphIdRef}
            AND "from_node"."kind" = ${qualifiedColumn("input_rows", edges.fromKind)}
            AND "from_node"."id" = ${qualifiedColumn("input_rows", edges.fromId)}
        )
          AND EXISTS (
            SELECT 1
            FROM "locked_endpoints" AS "to_node"
            WHERE "to_node"."graph_id" = ${graphIdRef}
              AND "to_node"."kind" = ${qualifiedColumn("input_rows", edges.toKind)}
              AND "to_node"."id" = ${qualifiedColumn("input_rows", edges.toId)}
          )
      )
    )
  `;
}

/**
 * The alias a durable convergence reads its identity incumbent under. That
 * branch admits the statement without the endpoint predicate — an incumbent
 * is returned through `ON CONFLICT`, never re-inserted — so it holds the
 * incumbent row with the same key-share lock: an incumbent hard-deleted
 * concurrently (with its endpoint) makes the branch wait and re-evaluate to
 * false instead of admitting a fresh insert the endpoint branch refused.
 */
const IDENTITY_OWNER_ALIAS = "identity_owner";

/**
 * Requires the exact source and target nodes to be live. All endpoint-guarded
 * edge insert statements use this one predicate so their liveness semantics
 * cannot diverge.
 *
 * Every statement that evaluates it also locks the two rows it reads with the
 * dialect's edge-endpoint lock, in the same `SELECT`: under PostgreSQL READ
 * COMMITTED a concurrent delete's row lock then makes this predicate wait and
 * be re-evaluated against the committed row, so an endpoint tombstoned by a
 * delete that read no edge for it fails the predicate instead of passing on
 * the stale live version.
 */
type EdgeEndpoints = Pick<
  InsertEdgeParams,
  "graphId" | "fromKind" | "fromId" | "toKind" | "toId"
>;

export function buildLiveEndpointPredicate(
  nodes: Tables["nodes"],
  params: Bindable<EdgeEndpoints>,
): SQL {
  const from = (column: Readonly<{ name: string }>): SQL =>
    qualifiedColumn("from_node", column);
  const to = (column: Readonly<{ name: string }>): SQL =>
    qualifiedColumn("to_node", column);

  return sql`
    ${from(nodes.graphId)} = ${params.graphId}
    AND ${from(nodes.kind)} = ${params.fromKind}
    AND ${from(nodes.id)} = ${params.fromId}
    AND ${from(nodes.deletedAt)} IS NULL
    AND ${to(nodes.graphId)} = ${params.graphId}
    AND ${to(nodes.kind)} = ${params.toKind}
    AND ${to(nodes.id)} = ${params.toId}
    AND ${to(nodes.deletedAt)} IS NULL
  `;
}

function buildMatchKeyPredicate(
  propsColumn: SQL,
  matchOn: readonly string[],
  matchProps: Record<string, unknown>,
): SQL {
  if (matchOn.length === 0) return sql`TRUE`;

  return sql.join(
    matchOn.map((field) => {
      const value =
        Object.prototype.hasOwnProperty.call(matchProps, field) ?
          matchProps[field]
        : undefined;
      if (value === undefined) {
        return sql`NOT (${propsColumn} ? ${field})`;
      }
      return sql`(${propsColumn} -> ${field}) = ${JSON.stringify(value)}::jsonb`;
    }),
    sql` AND `,
  );
}

/** What a single-edge insert stores, decided before any SQL is written. */
export type EdgeInsertValues = Readonly<{
  graphId: string;
  id: string;
  kind: string;
  fromKind: string;
  fromId: string;
  toKind: string;
  toId: string;
  props: string;
  matchIdentityName: string | undefined;
  matchIdentityKey: string | undefined;
  lowerBound: string | undefined;
  validTo: string | undefined;
  timestamp: string;
}>;

/**
 * As for nodes, the stored lower bound is decided by
 * {@link resolveStampedValidityLowerBound} against the very `timestamp` the
 * statement binds into `created_at` / `updated_at` — see `buildInsertNode` for
 * why the decision lives beside the builder rather than above it.
 */
export function edgeInsertStoredValues(
  params: InsertEdgeParams,
  timestamp: string,
): EdgeInsertValues {
  return {
    graphId: params.graphId,
    id: params.id,
    kind: params.kind,
    fromKind: params.fromKind,
    fromId: params.fromId,
    toKind: params.toKind,
    toId: params.toId,
    props: JSON.stringify(params.props),
    matchIdentityName: params.matchIdentity?.name,
    matchIdentityKey: params.matchIdentity?.key,
    // prettier-ignore
    lowerBound: resolveStampedValidityLowerBound(params.validFrom, params.validTo, timestamp),
    validTo: params.validTo,
    timestamp,
  };
}

/** The stored values in {@link edgeColumnList} order. */
function edgeInsertValuesSql(values: Bindable<EdgeInsertValues>): SQL {
  // eslint-disable-next-line unicorn/template-indent -- Match the enclosing INSERT indentation.
  return sql`${values.graphId}, ${values.id}, ${values.kind},
      ${values.fromKind}, ${values.fromId}, ${values.toKind}, ${values.toId},
      ${values.props}, ${sqlNull(values.matchIdentityName)}, ${sqlNull(values.matchIdentityKey)},
      ${sqlNull(values.lowerBound)}, ${sqlNull(values.validTo)},
      ${values.timestamp}, ${values.timestamp}`;
}

/**
 * Builds an INSERT query for an edge.
 * Uses raw column names in the column list (required by SQL syntax).
 */
export function buildInsertEdge(
  tables: Tables,
  values: Bindable<EdgeInsertValues>,
): SQL {
  const { edges } = tables;
  const columns = edgeColumnList(edges);

  return sql`
    INSERT INTO ${edges} (${columns})
    VALUES (
      ${edgeInsertValuesSql(values)}
    )
    RETURNING *
  `;
}

/**
 * Inserts an edge through two live-node predicates, so the usual endpoint
 * validation reads and row INSERT are one database statement on the success
 * path. A missing returned row is deliberately ambiguous: callers must run
 * their normal ordered endpoint diagnostics to preserve which public
 * `EndpointNotFoundError` wins when both endpoints are unavailable.
 *
 * The edge primary key remains an ordinary INSERT constraint. Consequently a
 * duplicate identity still raises the database error that the common backend
 * classifies, rather than being confused with a failed endpoint predicate.
 */
export function buildInsertEdgeIfEndpointsLive(
  tables: Tables,
  values: Bindable<EdgeInsertValues>,
  endpointLockClause: SQL,
): SQL {
  const { edges, nodes } = tables;
  const columns = edgeColumnList(edges);
  const nodeTable = quotedTableName(getTableName(nodes));

  return sql`
    INSERT INTO ${edges} (${columns})
    SELECT
      ${edgeInsertValuesSql(values)}
    FROM ${nodeTable} AS "from_node"
    CROSS JOIN ${nodeTable} AS "to_node"
    WHERE ${buildLiveEndpointPredicate(nodes, values)}
    ${endpointLockClause}
    RETURNING *
  `;
}

/**
 * Inserts the edge once per row of `relation`, which must hold at most one, when
 * its endpoints are live. An edge that has the id already is left as it is. No
 * row comes back then, nor when an endpoint is missing.
 */
export function buildInsertEdgeIfAbsentFromRelation(
  tables: Tables,
  values: Bindable<EdgeInsertValues>,
  relation: string,
  endpointLockClause: SQL,
): SQL {
  const { edges, nodes } = tables;
  const nodeTable = quotedTableName(getTableName(nodes));

  return sql`
    INSERT INTO ${edges} (${edgeColumnList(edges)})
    SELECT
      ${edgeInsertValuesSql(values)}
    FROM ${sql.identifier(relation)}
    CROSS JOIN ${nodeTable} AS "from_node"
    CROSS JOIN ${nodeTable} AS "to_node"
    WHERE ${buildLiveEndpointPredicate(nodes, values)}
    ${endpointLockClause}
    ON CONFLICT (${quotedColumn(edges.graphId)}, ${quotedColumn(edges.id)}) DO NOTHING
    RETURNING *
  `;
}

/**
 * Atomically converges an edge create on its endpoint/match-key identity.
 *
 * The existing-row CTE is materialized so it chooses a live row before a
 * tombstone and is evaluated from the same statement snapshot as the insert.
 * When it is empty, the INSERT ... SELECT validates both endpoints and writes
 * the edge. The discriminator is intentionally returned as an extra column;
 * row mappers ignore it while the command executor can distinguish `found`
 * from `created` without a second round trip.
 *
 * The dialect adapter owns the JSON match predicate, so both bundled SQL
 * engines consume this common statement shape.
 */
export function buildConvergeEdgeCreate(
  tables: Tables,
  input: ConvergeEdgeCreateParams,
  endpointLock: RowLockClause,
): SQL {
  const { edges, nodes } = tables;
  const { params, match, timestamp } = input;
  const propsJson = JSON.stringify(params.props);
  const columns = edgeColumnList(edges);
  const edgeTable = quotedTableName(getTableName(edges));
  const nodeTable = quotedTableName(getTableName(nodes));
  const edgeGraphId = qualifiedColumn("candidate", edges.graphId);
  const edgeKind = qualifiedColumn("candidate", edges.kind);
  const edgeFromKind = qualifiedColumn("candidate", edges.fromKind);
  const edgeFromId = qualifiedColumn("candidate", edges.fromId);
  const edgeToKind = qualifiedColumn("candidate", edges.toKind);
  const edgeToId = qualifiedColumn("candidate", edges.toId);
  const edgeProps = qualifiedColumn("candidate", edges.props);
  const edgeDeletedAt = qualifiedColumn("candidate", edges.deletedAt);
  const edgeCreatedAt = qualifiedColumn("candidate", edges.createdAt);
  const edgeId = qualifiedColumn("candidate", edges.id);

  if (match.kind === "durable") {
    const matchIdentityName = sql.identifier(edges.matchIdentityName.name);
    const matchIdentityKey = sql.identifier(edges.matchIdentityKey.name);
    const schemaFenceJoin =
      input.schemaFence === undefined ?
        sql``
      : sql`
        CROSS JOIN (
          SELECT ${tables.schemaVersions.version}
          FROM ${tables.schemaVersions}
          WHERE ${tables.schemaVersions.graphId} = ${input.schemaFence.graphId}
            AND ${tables.schemaVersions.version} = ${input.schemaFence.expectedVersion}
            AND ${tables.schemaVersions.isActive} = TRUE
          ${input.schemaLockClause ?? sql``}
        ) AS "schema_fence"
      `;
    return sql`
      INSERT INTO ${edges} (${columns})
      SELECT
        ${params.graphId}, ${params.id}, ${params.kind},
        ${params.fromKind}, ${params.fromId}, ${params.toKind}, ${params.toId},
        ${propsJson}, ${match.identity.name}, ${match.identity.key},
        ${sqlNull(resolveStampedValidityLowerBound(params.validFrom, params.validTo, timestamp))}, ${sqlNull(params.validTo)},
        ${timestamp}, ${timestamp}
      FROM (SELECT 1 AS present) AS "candidate_write"
      ${schemaFenceJoin}
      WHERE EXISTS (
        SELECT 1
        FROM ${nodeTable} AS "from_node"
        CROSS JOIN ${nodeTable} AS "to_node"
        WHERE ${buildLiveEndpointPredicate(nodes, params)}
        ${endpointLock(liveEndpointLockOrder(params))}
      ) OR EXISTS (
        SELECT 1
        FROM ${edges} AS "identity_owner"
        WHERE ${qualifiedColumn("identity_owner", edges.graphId)} = ${params.graphId}
          AND ${qualifiedColumn("identity_owner", edges.kind)} = ${params.kind}
          AND ${qualifiedColumn("identity_owner", edges.matchIdentityName)} = ${match.identity.name}
          AND ${qualifiedColumn("identity_owner", edges.matchIdentityKey)} = ${match.identity.key}
        ${endpointLock([IDENTITY_OWNER_ALIAS])}
      )
      ON CONFLICT (${sql.identifier(edges.graphId.name)}, ${sql.identifier(edges.kind.name)}, ${matchIdentityName}, ${matchIdentityKey})
      DO UPDATE SET ${matchIdentityKey} = excluded.${matchIdentityKey}
      WHERE ${edges.id} <> ${params.id}
      RETURNING *, CASE WHEN ${edges.id} = ${params.id} THEN 1 ELSE 0 END AS write_discriminator
    `;
  }

  return sql`
    WITH existing AS MATERIALIZED (
      SELECT "candidate".*, 0::integer AS write_discriminator
      FROM ${edgeTable} AS "candidate"
      WHERE ${edgeGraphId} = ${params.graphId}
        AND ${edgeKind} = ${params.kind}
        AND ${edgeFromKind} = ${params.fromKind}
        AND ${edgeFromId} = ${params.fromId}
        AND ${edgeToKind} = ${params.toKind}
        AND ${edgeToId} = ${params.toId}
        AND ${buildMatchKeyPredicate(edgeProps, match.matchOn, match.props)}
      ORDER BY ${edgeDeletedAt} IS NULL DESC, ${edgeCreatedAt} DESC, ${edgeId} DESC
      LIMIT 1
    ),
    inserted AS (
      INSERT INTO ${edges} (${columns})
      SELECT
        ${params.graphId}, ${params.id}, ${params.kind},
        ${params.fromKind}, ${params.fromId}, ${params.toKind}, ${params.toId},
        ${propsJson}, ${sqlNull(params.matchIdentity?.name)}, ${sqlNull(params.matchIdentity?.key)},
        ${sqlNull(resolveStampedValidityLowerBound(params.validFrom, params.validTo, timestamp))}, ${sqlNull(params.validTo)},
        ${timestamp}, ${timestamp}
      FROM ${nodeTable} AS "from_node"
      CROSS JOIN ${nodeTable} AS "to_node"
      WHERE NOT EXISTS (SELECT 1 FROM existing)
        AND ${buildLiveEndpointPredicate(nodes, params)}
      ${endpointLock(liveEndpointLockOrder(params))}
      RETURNING *, 1::integer AS write_discriminator
    )
    SELECT * FROM existing
    UNION ALL
    SELECT * FROM inserted
    LIMIT 1
  `;
}

function edgeInputColumns(edges: Tables["edges"]) {
  return [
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
  ] as const;
}

type EdgeInputColumns = ReturnType<typeof edgeInputColumns>;

type ConvergeEdgePostimage = Readonly<{
  graphId: string;
  id: string;
  kind: string;
  fromKind: string;
  fromId: string;
  toKind: string;
  toId: string;
  propsJson: string;
  matchIdentityName: string;
  matchIdentityKey: string;
  storedLowerBound: string | undefined;
  storedUpperBound: string | undefined;
}>;

/**
 * SQLite/libsql arm of {@link buildAtomicConvergeEdges}. Kept at top-level
 * indentation so the emitted SQL matches `origin/main` byte-for-byte.
 */
function buildSqliteAtomicConvergeEdges(
  tables: Tables,
  postimages: readonly ConvergeEdgePostimage[],
  inputColumns: EdgeInputColumns,
  inputSelect: SQL,
  timestamp: string,
  schemaFence: SchemaWriteFenceParams,
  schemaLockClause: SQL,
  endpointLock: RowLockClause,
): SQL {
  const { edges, nodes, schemaVersions } = tables;
  const columns = edgeColumnList(edges);
  const inputColumnList = sql.raw(
    inputColumns
      .map((column) => `"${column.name.replaceAll('"', '""')}"`)
      .join(", "),
  );
  const values = sql.join(
    postimages.map((postimage) => {
      return sql`
        (
                ${castBoundValueForColumn(edges.graphId, postimage.graphId)},
                ${castBoundValueForColumn(edges.id, postimage.id)},
                ${castBoundValueForColumn(edges.kind, postimage.kind)},
                ${castBoundValueForColumn(edges.fromKind, postimage.fromKind)},
                ${castBoundValueForColumn(edges.fromId, postimage.fromId)},
                ${castBoundValueForColumn(edges.toKind, postimage.toKind)},
                ${castBoundValueForColumn(edges.toId, postimage.toId)},
                ${castBoundValueForColumn(edges.props, postimage.propsJson)},
                ${castBoundValueForColumn(edges.matchIdentityName, postimage.matchIdentityName)},
                ${castBoundValueForColumn(edges.matchIdentityKey, postimage.matchIdentityKey)},
                ${castBoundValueForColumn(edges.validFrom, sqlNull(postimage.storedLowerBound))},
                ${castBoundValueForColumn(edges.validTo, sqlNull(postimage.storedUpperBound))},
                ${castBoundValueForColumn(edges.createdAt, timestamp)},
                ${castBoundValueForColumn(edges.updatedAt, timestamp)}
              )
      `;
    }),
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

/**
 * Builds the closed-program form of durable edge convergence.
 *
 * Unlike the interactive command above, an atomic program cannot turn an
 * empty RETURNING slot into an error after earlier slots have committed.  The
 * input therefore carries an explicit NULL-primary-key sentinel for a stale
 * endpoint, while the identity arbiter uses a NOT NULL created_at sentinel
 * for the impossible same-id conflict.  A conflict with another id is a
 * no-op update and returns that incumbent row. Tombstones are returned
 * unchanged; the paired refusal statement rolls the whole program back so the
 * Store can run its schema-aware resurrection path.
 */
export function buildAtomicConvergeEdges(
  tables: Tables,
  dialect: SqlDialect,
  input: AtomicConvergeEdgesParams,
  endpointLock: RowLockClause,
): SQL {
  const { edges, schemaVersions } = tables;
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
  const inputColumns = edgeInputColumns(edges);
  const convergePostimages: readonly ConvergeEdgePostimage[] = entries.map(
    (entry) => {
      const { params, match } = entry;
      if (match.kind !== "durable") {
        throw new CompilerInvariantError(
          "Atomic edge convergence received a dynamic match key.",
        );
      }
      return {
        graphId: params.graphId,
        id: params.id,
        kind: params.kind,
        fromKind: params.fromKind,
        fromId: params.fromId,
        toKind: params.toKind,
        toId: params.toId,
        propsJson: JSON.stringify(params.props),
        matchIdentityName: match.identity.name,
        matchIdentityKey: match.identity.key,
        // prettier-ignore
        storedLowerBound: resolveStampedValidityLowerBound(params.validFrom, params.validTo, timestamp),
        storedUpperBound: params.validTo,
      };
    },
  );
  const inputSelect = sql.join(
    inputColumns.map((column) =>
      sql.raw(`"write_rows"."${column.name.replaceAll('"', '""')}"`),
    ),
    sql`, `,
  );
  if (!DIALECT_LOCKS_BATCH_ENDPOINTS[dialect]) {
    return buildSqliteAtomicConvergeEdges(
      tables,
      convergePostimages,
      inputColumns,
      inputSelect,
      timestamp,
      schemaFence,
      schemaLockClause,
      endpointLock,
    );
  }

  const orderedEndpoints = resolveOrderedBatchEndpoints(
    entries.map((entry) => entry.params),
    schemaFence.graphId,
  );
  const pgOmittedColumns = new Set<object>([
    ...(orderedEndpoints.singleGraphId ? [edges.graphId] : []),
    edges.createdAt,
    edges.updatedAt,
  ]);
  const pgInputColumns = inputColumns.filter(
    (column) => !pgOmittedColumns.has(column),
  );
  const pgInputColumnList = sql.raw(
    pgInputColumns
      .map((column) => `"${column.name.replaceAll('"', '""')}"`)
      .join(", "),
  );
  const pgValues = sql.join(
    convergePostimages.map((postimage) => {
      const rowCells: SQL[] = [];
      if (!orderedEndpoints.singleGraphId) {
        rowCells.push(
          castBoundValueForColumn(edges.graphId, postimage.graphId),
        );
      }
      rowCells.push(
        castBoundValueForColumn(edges.id, postimage.id),
        castBoundValueForColumn(edges.kind, postimage.kind),
        castBoundValueForColumn(edges.fromKind, postimage.fromKind),
        castBoundValueForColumn(edges.fromId, postimage.fromId),
        castBoundValueForColumn(edges.toKind, postimage.toKind),
        castBoundValueForColumn(edges.toId, postimage.toId),
        castBoundValueForColumn(edges.props, postimage.propsJson),
        castBoundValueForColumn(
          edges.matchIdentityName,
          postimage.matchIdentityName,
        ),
        castBoundValueForColumn(
          edges.matchIdentityKey,
          postimage.matchIdentityKey,
        ),
        castBoundValueForColumn(
          edges.validFrom,
          sqlNull(postimage.storedLowerBound),
        ),
        castBoundValueForColumn(
          edges.validTo,
          sqlNull(postimage.storedUpperBound),
        ),
      );
      return sql`(${sql.join(rowCells, sql`, `)})`;
    }),
    sql`, `,
  );
  const graphIdRef =
    orderedEndpoints.singleGraphId ?
      sql.raw('"schema_fence"."graph_id"')
    : qualifiedColumn("input_rows", edges.graphId);
  const pgFence = sql`
    SELECT
      ${schemaVersions.graphId} AS "graph_id",
      ${schemaVersions.version},
      ${castBoundValueForColumn(edges.createdAt, timestamp)} AS "ts"
    FROM ${schemaVersions}
    WHERE ${schemaVersions.graphId} = ${schemaFence.graphId}
      AND ${schemaVersions.version} = ${schemaFence.expectedVersion}
      AND ${schemaVersions.isActive} = TRUE
    ${schemaLockClause}
  `;
  const pgRowSelect = sql.join(
    inputColumns.map((column) => {
      if (column === edges.graphId && orderedEndpoints.singleGraphId) {
        return sql`${graphIdRef} AS ${quotedColumn(column)}`;
      }
      if (column === edges.createdAt || column === edges.updatedAt) {
        return sql`"schema_fence"."ts" AS ${quotedColumn(column)}`;
      }
      return qualifiedColumn("input_rows", column);
    }),
    sql`, `,
  );
  const pgSentinelSelect = sql.join(
    inputColumns.map((column) =>
      column === edges.id ?
        castBoundValueForColumn(column, sql.raw("NULL"))
      : qualifiedColumn("input_rows", column),
    ),
    sql`, `,
  );
  const pgIdentityOwnerPredicate = sql`
    EXISTS (
      SELECT 1
      FROM ${edges} AS "identity_owner"
      WHERE ${qualifiedColumn("identity_owner", edges.graphId)} = ${graphIdRef}
        AND ${qualifiedColumn("identity_owner", edges.kind)} = ${qualifiedColumn("input_rows", edges.kind)}
        AND ${qualifiedColumn("identity_owner", edges.matchIdentityName)} = ${qualifiedColumn("input_rows", edges.matchIdentityName)}
        AND ${qualifiedColumn("identity_owner", edges.matchIdentityKey)} = ${qualifiedColumn("input_rows", edges.matchIdentityKey)}
      ${endpointLock([IDENTITY_OWNER_ALIAS])}
    )
  `;
  const lockedEndpointPredicate = buildLockedBatchEndpointsPredicate(
    edges,
    orderedEndpoints.count,
    graphIdRef,
  );
  return sql`
    WITH "schema_fence" AS MATERIALIZED (${pgFence}),
    ${buildLockedBatchEndpointsCte(tables, orderedEndpoints, endpointLock)},
    "input_rows" (${pgInputColumnList}) AS (VALUES ${pgValues}),
    "valid_rows" AS (
      SELECT ${pgRowSelect}
      FROM "input_rows"
      CROSS JOIN "schema_fence"
      WHERE ${lockedEndpointPredicate} OR ${pgIdentityOwnerPredicate}
    ),
    "invalid_rows" AS (
      SELECT ${pgRowSelect}
      FROM "input_rows"
      CROSS JOIN "schema_fence"
      WHERE NOT (${lockedEndpointPredicate} OR ${pgIdentityOwnerPredicate})
    ), "write_rows" AS (
      SELECT * FROM "valid_rows"
      UNION ALL
      SELECT ${pgSentinelSelect}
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

/**
 * Forces a tombstoned winner to roll the native program back.
 *
 * Resurrection merges a partial input through the edge's Zod update schema.
 * SQL cannot reproduce arbitrary user transforms without first returning the
 * incumbent to the Store, so the closed path refuses that state and lets the
 * complete portable path own it.
 */
export function buildAtomicConvergeEdgesTombstoneRefusal(
  tables: Tables,
  input: Omit<AtomicConvergeEdgesParams, "timestamp">,
): SQL {
  const { edges, schemaVersions } = tables;
  const { entries, schemaFence, schemaLockClause } = input;
  if (
    entries.length === 0 ||
    entries.some((entry) => entry.match.kind !== "durable")
  ) {
    throw new CompilerInvariantError(
      "Atomic edge tombstone refusal requires at least one durable identity.",
    );
  }
  const requested = sql.join(
    entries.map((entry) => {
      if (entry.match.kind !== "durable") {
        throw new CompilerInvariantError(
          "Atomic edge tombstone refusal received a dynamic match key.",
        );
      }
      return sql`
        (
                ${entry.params.graphId}, ${entry.params.kind},
                ${entry.match.identity.name}, ${entry.match.identity.key}
              )
      `;
    }),
    sql`, `,
  );
  return sql`
    WITH "requested" ("graph_id", "kind", "identity_name", "identity_key")
    AS (VALUES ${requested})
    UPDATE ${edges}
    SET ${sql.identifier(edges.updatedAt.name)} = NULL
    WHERE ${edges.deletedAt} IS NOT NULL
      AND EXISTS (
        SELECT 1 FROM "requested"
        WHERE "requested"."graph_id" = ${edges.graphId}
          AND "requested"."kind" = ${edges.kind}
          AND "requested"."identity_name" = ${edges.matchIdentityName}
          AND "requested"."identity_key" = ${edges.matchIdentityKey}
      )
      AND EXISTS (
        SELECT 1
        FROM ${schemaVersions}
        WHERE ${schemaVersions.graphId} = ${schemaFence.graphId}
          AND ${schemaVersions.version} = ${schemaFence.expectedVersion}
          AND ${schemaVersions.isActive} = TRUE
        ${schemaLockClause}
      )
  `;
}

/**
 * Combines the schema-version shared fence, both live endpoint predicates and
 * the edge insert. PostgreSQL supplies `FOR SHARE` for the schema fence and
 * `FOR KEY SHARE` for the endpoints; SQLite supplies empty clauses because its
 * surrounding `BEGIN IMMEDIATE` is the fence.
 */
export function buildInsertEdgeIfEndpointsLiveWithSchemaFence(
  tables: Tables,
  values: Bindable<EdgeInsertValues>,
  schemaFence: Bindable<SchemaWriteFenceParams>,
  schemaLockClause: SQL,
  endpointLockClause: SQL,
): SQL {
  const { edges, nodes, schemaVersions } = tables;
  const columns = edgeColumnList(edges);
  const nodeTable = quotedTableName(getTableName(nodes));

  return sql`
    INSERT INTO ${edges} (${columns})
    SELECT
      ${edgeInsertValuesSql(values)}
    FROM ${nodeTable} AS "from_node"
    CROSS JOIN ${nodeTable} AS "to_node"
    CROSS JOIN (
      SELECT ${schemaVersions.version}
      FROM ${schemaVersions}
      WHERE ${schemaVersions.graphId} = ${schemaFence.graphId}
        AND ${schemaVersions.version} = ${schemaFence.expectedVersion}
        AND ${schemaVersions.isActive} = TRUE
      ${schemaLockClause}
    ) AS "schema_fence"
    WHERE ${buildLiveEndpointPredicate(nodes, values)}
    ${endpointLockClause}
    RETURNING *
  `;
}

/**
 * Builds an INSERT query for an edge without RETURNING payload.
 */
export function buildInsertEdgeNoReturn(
  tables: Tables,
  params: InsertEdgeParams,
  timestamp: string,
): SQL {
  const { edges } = tables;
  const columns = edgeColumnList(edges);

  return sql`
    INSERT INTO ${edges} (${columns})
    VALUES ${edgeInsertValue(params, timestamp)}
  `;
}

function edgeInsertValue(params: InsertEdgeParams, timestamp: string): SQL {
  const propsJson = JSON.stringify(params.props);
  return sql`(${params.graphId}, ${params.id}, ${params.kind}, ${params.fromKind}, ${params.fromId}, ${params.toKind}, ${params.toId}, ${propsJson}, ${sqlNull(params.matchIdentity?.name)}, ${sqlNull(params.matchIdentity?.key)}, ${sqlNull(resolveStampedValidityLowerBound(params.validFrom, params.validTo, timestamp))}, ${sqlNull(params.validTo)}, ${timestamp}, ${timestamp})`;
}

function edgeInsertValues(
  params: readonly InsertEdgeParams[],
  timestamp: string,
): SQL[] {
  return params.map((edgeParams) => edgeInsertValue(edgeParams, timestamp));
}

/**
 * Builds a batched INSERT query for edges without RETURNING payload.
 */
export function buildInsertEdgesBatch(
  tables: Tables,
  params: readonly InsertEdgeParams[],
  timestamp: string,
): SQL {
  const { edges } = tables;
  const columns = edgeColumnList(edges);
  const values = edgeInsertValues(params, timestamp);

  return sql`
    INSERT INTO ${edges} (${columns})
    VALUES ${sql.join(values, sql`, `)}
  `;
}

/**
 * Builds a batched INSERT query for edges with RETURNING *.
 */
export function buildInsertEdgesBatchReturning(
  tables: Tables,
  params: readonly InsertEdgeParams[],
  timestamp: string,
): SQL {
  const { edges } = tables;
  const columns = edgeColumnList(edges);
  const values = edgeInsertValues(params, timestamp);

  return sql`
    INSERT INTO ${edges} (${columns})
    VALUES ${sql.join(values, sql`, `)}
    RETURNING *
  `;
}

/**
 * SQLite/libsql arm of {@link buildInsertEdgesBatchWithSchemaFenceStatement}.
 * Kept at top-level indentation so the emitted SQL matches `origin/main`
 * byte-for-byte.
 */
function buildSqliteInsertEdgesBatchWithSchemaFenceStatement(
  tables: Tables,
  postimages: readonly ReturnType<typeof atomicEdgeCreatePostimage>[],
  inputColumns: EdgeInputColumns,
  schemaFence: SchemaWriteFenceParams,
  schemaLockClause: SQL,
  endpointLock: RowLockClause,
  durableConflictRefusal: SQL,
  result: SQL,
): SQL {
  const { edges, nodes, schemaVersions } = tables;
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
  const values = postimages.map((postimage) => {
    return sql`
      (
            ${castBoundValueForColumn(edges.graphId, postimage.graphId)},
            ${castBoundValueForColumn(edges.id, postimage.id)},
            ${castBoundValueForColumn(edges.kind, postimage.kind)},
            ${castBoundValueForColumn(edges.fromKind, postimage.fromKind)},
            ${castBoundValueForColumn(edges.fromId, postimage.fromId)},
            ${castBoundValueForColumn(edges.toKind, postimage.toKind)},
            ${castBoundValueForColumn(edges.toId, postimage.toId)},
            ${castBoundValueForColumn(edges.props, postimage.propsJson)},
            ${castBoundValueForColumn(edges.matchIdentityName, sqlNull(postimage.matchIdentityName))},
            ${castBoundValueForColumn(edges.matchIdentityKey, sqlNull(postimage.matchIdentityKey))},
            ${castBoundValueForColumn(edges.validFrom, sqlNull(postimage.storedLowerBound))},
            ${castBoundValueForColumn(edges.validTo, sqlNull(postimage.storedUpperBound))},
            ${castBoundValueForColumn(edges.createdAt, postimage.createdAt)},
            ${castBoundValueForColumn(edges.updatedAt, postimage.updatedAt)}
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

function buildBatchEdgeSchemaFencePrefix(
  tables: Tables,
  timestamp: string,
  schemaFence: SchemaWriteFenceParams,
  schemaLockClause: SQL,
): SQL {
  const { edges, schemaVersions } = tables;
  return sql`
    WITH "schema_fence" AS MATERIALIZED (
      SELECT
        ${schemaVersions.graphId} AS "graph_id",
        ${schemaVersions.version},
        ${castBoundValueForColumn(edges.createdAt, timestamp)} AS "ts"
      FROM ${schemaVersions}
      WHERE ${schemaVersions.graphId} = ${schemaFence.graphId}
        AND ${schemaVersions.version} = ${schemaFence.expectedVersion}
        AND ${schemaVersions.isActive} = TRUE
      ${schemaLockClause}
    ),
  `;
}

/**
 * Holds the entire operation's live endpoints in canonical order before its
 * separate INSERT or claim statements. Even an empty INSERT fires statement
 * triggers. Keep this a SELECT, with a server-side assertion that aborts the
 * closed program before a later snapshot can introduce an absent endpoint.
 * Cast the result of the CASE so the invalid value is evaluated only on
 * refusal. A stale schema leaves the existing version check in charge.
 */
export function buildLockEdgeBatchEndpointsWithSchemaFence(
  tables: Tables,
  dialect: SqlDialect,
  params: readonly InsertEdgeParams[],
  timestamp: string,
  schemaFence: SchemaWriteFenceParams,
  schemaLockClause: SQL,
  endpointLock: RowLockClause,
): SQL | undefined {
  if (!DIALECT_LOCKS_BATCH_ENDPOINTS[dialect]) return;
  const ordered = resolveOrderedBatchEndpoints(params, schemaFence.graphId);
  return sql`
    ${buildBatchEdgeSchemaFencePrefix(tables, timestamp, schemaFence, schemaLockClause)}
    ${buildLockedBatchEndpointsCte(tables, ordered, endpointLock)}
    SELECT CAST(CASE
      WHEN EXISTS (SELECT 1 FROM "schema_fence")
        AND (SELECT COUNT(*) FROM "locked_endpoints") < ${sql.raw(String(ordered.count))}
      THEN ${sql.raw("'" + ENDPOINT_LOCK_REFUSAL + "'")}
      ELSE '1'
    END AS integer) AS "locked"
  `;
}

function buildInsertEdgesBatchWithSchemaFenceStatement(
  tables: Tables,
  dialect: SqlDialect,
  params: readonly InsertEdgeParams[],
  timestamp: string,
  schemaFence: SchemaWriteFenceParams,
  schemaLockClause: SQL,
  endpointLock: RowLockClause,
  returning: boolean,
): SQL {
  const { edges } = tables;
  const inputColumns = edgeInputColumns(edges);
  const postimages = params.map((edgeParams) =>
    atomicEdgeCreatePostimage(edgeParams, timestamp),
  );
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

  // The invalid-endpoint arm deliberately inserts a NULL primary-key id. It
  // turns a missing endpoint into a statement error, so an atomic transport
  // rolls back earlier chunks instead of committing the valid chunks while a
  // later chunk quietly returns zero rows. A missing schema fence produces no
  // guard row, preserving the all-zero stale-fence sentinel for the store.
  if (!DIALECT_LOCKS_BATCH_ENDPOINTS[dialect]) {
    return buildSqliteInsertEdgesBatchWithSchemaFenceStatement(
      tables,
      postimages,
      inputColumns,
      schemaFence,
      schemaLockClause,
      endpointLock,
      durableConflictRefusal,
      result,
    );
  }

  const orderedEndpoints = resolveOrderedBatchEndpoints(
    params,
    schemaFence.graphId,
  );
  const hasDurable = durableRowCount > 0;
  const allDefaultLowerBound = postimages.every(
    (postimage) => postimage.storedLowerBound === timestamp,
  );
  const allNullValidTo = postimages.every(
    (postimage) => postimage.storedUpperBound === undefined,
  );
  const graphIdRef =
    orderedEndpoints.singleGraphId ?
      sql.raw('"schema_fence"."graph_id"')
    : qualifiedColumn("input_rows", edges.graphId);
  const hoistedColumnExprs = new Map<object, SQL>([
    [edges.createdAt, sql.raw('"schema_fence"."ts"')],
    [edges.updatedAt, sql.raw('"schema_fence"."ts"')],
  ]);
  if (orderedEndpoints.singleGraphId) {
    hoistedColumnExprs.set(edges.graphId, graphIdRef);
  }
  if (!hasDurable) {
    hoistedColumnExprs.set(
      edges.matchIdentityName,
      castBoundValueForColumn(edges.matchIdentityName, sql.raw("NULL")),
    );
    hoistedColumnExprs.set(
      edges.matchIdentityKey,
      castBoundValueForColumn(edges.matchIdentityKey, sql.raw("NULL")),
    );
  }
  if (allDefaultLowerBound) {
    hoistedColumnExprs.set(edges.validFrom, sql.raw('"schema_fence"."ts"'));
  }
  if (allNullValidTo) {
    hoistedColumnExprs.set(
      edges.validTo,
      castBoundValueForColumn(edges.validTo, sql.raw("NULL")),
    );
  }
  const pgInputColumns = inputColumns.filter(
    (column) => !hoistedColumnExprs.has(column),
  );
  const pgInputColumnList = sql.raw(
    pgInputColumns
      .map((column) => `"${column.name.replaceAll('"', '""')}"`)
      .join(", "),
  );
  const pgValues = postimages.map((postimage) => {
    const rowCells: SQL[] = [];
    if (!orderedEndpoints.singleGraphId) {
      rowCells.push(castBoundValueForColumn(edges.graphId, postimage.graphId));
    }
    rowCells.push(
      castBoundValueForColumn(edges.id, postimage.id),
      castBoundValueForColumn(edges.kind, postimage.kind),
      castBoundValueForColumn(edges.fromKind, postimage.fromKind),
      castBoundValueForColumn(edges.fromId, postimage.fromId),
      castBoundValueForColumn(edges.toKind, postimage.toKind),
      castBoundValueForColumn(edges.toId, postimage.toId),
      castBoundValueForColumn(edges.props, postimage.propsJson),
    );
    if (hasDurable) {
      rowCells.push(
        castBoundValueForColumn(
          edges.matchIdentityName,
          sqlNull(postimage.matchIdentityName),
        ),
        castBoundValueForColumn(
          edges.matchIdentityKey,
          sqlNull(postimage.matchIdentityKey),
        ),
      );
    }
    if (!allDefaultLowerBound) {
      rowCells.push(
        castBoundValueForColumn(
          edges.validFrom,
          sqlNull(postimage.storedLowerBound),
        ),
      );
    }
    if (!allNullValidTo) {
      rowCells.push(
        castBoundValueForColumn(
          edges.validTo,
          sqlNull(postimage.storedUpperBound),
        ),
      );
    }
    return sql`(${sql.join(rowCells, sql`, `)})`;
  });
  const pgRowSelect = sql.join(
    inputColumns.map(
      (column) =>
        hoistedColumnExprs.get(column) ?? qualifiedColumn("input_rows", column),
    ),
    sql`, `,
  );
  const pgSentinelSelect = sql.join(
    inputColumns.map((column) =>
      column === edges.id ?
        castBoundValueForColumn(column, sql.raw("NULL"))
      : (hoistedColumnExprs.get(column) ??
        qualifiedColumn("input_rows", column)),
    ),
    sql`, `,
  );
  return sql`
    ${buildBatchEdgeSchemaFencePrefix(tables, timestamp, schemaFence, schemaLockClause)}
    ${buildLockedBatchEndpointsCte(tables, orderedEndpoints, endpointLock)},
    "input_rows" (${pgInputColumnList}) AS (
      VALUES ${sql.join(pgValues, sql`, `)}
    )
    INSERT INTO ${edges} (${edgeColumnList(edges)})
    SELECT ${pgRowSelect}
    FROM "input_rows"
    CROSS JOIN "schema_fence"
    WHERE ${buildLockedBatchEndpointsPredicate(edges, orderedEndpoints.count, graphIdRef)}
    UNION ALL
    (
      SELECT ${pgSentinelSelect}
      FROM "input_rows"
      CROSS JOIN "schema_fence"
      WHERE (SELECT COUNT(*) FROM "locked_endpoints") < ${sql.raw(String(orderedEndpoints.count))}
      LIMIT 1
    )
    ${durableConflictRefusal}
    ${result}
  `;
}

/**
 * Builds one schema-fenced edge batch whose every input endpoint must be
 * live. A missing endpoint is a SQL error rather than a zero-row member, so
 * native multi-statement transports cannot commit earlier chunks partially.
 */
export function buildInsertEdgesBatchWithSchemaFence(
  tables: Tables,
  dialect: SqlDialect,
  params: readonly InsertEdgeParams[],
  timestamp: string,
  schemaFence: SchemaWriteFenceParams,
  schemaLockClause: SQL,
  endpointLock: RowLockClause,
): SQL {
  return buildInsertEdgesBatchWithSchemaFenceStatement(
    tables,
    dialect,
    params,
    timestamp,
    schemaFence,
    schemaLockClause,
    endpointLock,
    false,
  );
}

/** Schema-fenced edge batch variant returning inserted edge rows. */
export function buildInsertEdgesBatchReturningWithSchemaFence(
  tables: Tables,
  dialect: SqlDialect,
  params: readonly InsertEdgeParams[],
  timestamp: string,
  schemaFence: SchemaWriteFenceParams,
  schemaLockClause: SQL,
  endpointLock: RowLockClause,
): SQL {
  return buildInsertEdgesBatchWithSchemaFenceStatement(
    tables,
    dialect,
    params,
    timestamp,
    schemaFence,
    schemaLockClause,
    endpointLock,
    true,
  );
}

/**
 * Builds one durable-identity batch insert. Identity conflicts are deliberately
 * ignored and omitted from RETURNING; the store maps those omissions to the
 * typed durable-identity refusal, while primary-key conflicts still reach the
 * normal duplicate-key classifier.
 */
export function buildInsertEdgesDurableBatchReturning(
  tables: Tables,
  params: readonly InsertEdgeParams[],
  timestamp: string,
): SQL {
  const { edges } = tables;
  const columns = edgeColumnList(edges);
  const values = edgeInsertValues(params, timestamp);

  return sql`
    INSERT INTO ${edges} (${columns})
    VALUES ${sql.join(values, sql`, `)}
    ON CONFLICT (
      ${sql.identifier(edges.graphId.name)},
      ${sql.identifier(edges.kind.name)},
      ${sql.identifier(edges.matchIdentityName.name)},
      ${sql.identifier(edges.matchIdentityKey.name)}
    ) DO NOTHING
    RETURNING *
  `;
}

/**
 * Builds a SELECT query to get an edge by id.
 * Returns the edge regardless of deletion status (store layer handles filtering).
 */
export function buildGetEdge(
  tables: Tables,
  graphId: string | Placeholder,
  id: string | Placeholder,
): SQL {
  const { edges } = tables;

  return sql`
    SELECT * FROM ${edges}
    WHERE ${edges.graphId} = ${graphId}
      AND ${edges.id} = ${id}
  `;
}

/**
 * Builds a SELECT query to get multiple edges by ids.
 * Returns edges regardless of deletion status (store layer handles filtering).
 */
export function buildGetEdges(
  tables: Tables,
  graphId: string | Placeholder,
  ids: BoundIds,
): SQL {
  const { edges } = tables;

  return sql`
    SELECT * FROM ${edges}
    WHERE ${edges.graphId} = ${graphId}
      AND ${isOneOfIds(edges.id, ids)}
  `;
}

/**
 * {@link buildGetEdges}, locking the rows in code-point order of `id` with the
 * lock a node update's planning read takes.
 */
export function buildLockEdges(
  tables: Tables,
  dialect: SqlDialect,
  graphId: string | Placeholder,
  ids: BoundIds,
  rowLock: RowLockClause,
): SQL {
  return sql`
    ${buildGetEdges(tables, graphId, ids)}
    ORDER BY ${codePointOrderKey(portableSql.identifier(tables.edges.id.name), dialect)}
    ${rowLock()}
  `;
}

/** The edges a write of several edges applies to. */
type EdgeWriteTargets = Readonly<{
  /** The relations the write's WITH list needs, if any. */
  relations: readonly SQL[];
  /** Whether the write's own target row is one of them. */
  isTarget: SQL;
}>;

/**
 * The edges matching `condition`, locked in id order when `rowLock` is given.
 *
 * An UPDATE or DELETE locks each row where its scan finds it. Two writes of the
 * same edges could then each hold a row the other needs, so on an engine with
 * row locks every write that can reach more than one edge takes its rows from
 * this relation, in the order {@link buildLockEdges} uses.
 * `specs/LockOrder.tla` models the order.
 *
 * `condition` may name only what no write of a stored edge changes. PostgreSQL
 * READ COMMITTED checks the write's own predicates again after a wait, so
 * everything else belongs beside `isTarget`. A statement that locks the schema
 * row states that as `schemaFence`, so it holds that row before any edge.
 */
function edgeWriteTargets(
  tables: Tables,
  dialect: SqlDialect,
  condition: SQL,
  rowLock: RowLockClause | undefined,
  schemaFence: SQL = sql.empty(),
): EdgeWriteTargets {
  if (rowLock === undefined) return { relations: [], isTarget: condition };
  const { edges } = tables;
  const locked = sql.identifier(
    statementRelationNames(tables, ["tg_locked_edges"]).tg_locked_edges,
  );
  return {
    relations: [
      sql`
        ${locked} AS (
          SELECT ${edges.graphId}, ${edges.id} FROM ${edges}
          WHERE ${condition}${schemaFence}
          ORDER BY ${codePointOrderKey(portableSql.identifier(edges.id.name), dialect)}
          ${rowLock()}
        )
      `,
    ],
    isTarget: sql`(${edges.graphId}, ${edges.id}) IN (SELECT ${quotedColumn(edges.graphId)}, ${quotedColumn(edges.id)} FROM ${locked})`,
  };
}

/** {@link edgeWriteTargets} for the edges `ids`; one edge needs no order. */
function edgeWriteTargetsByIds(
  tables: Tables,
  dialect: SqlDialect,
  graphId: string,
  ids: readonly string[],
  rowLock: RowLockClause | undefined,
  schemaFence?: SQL,
): EdgeWriteTargets {
  const { edges } = tables;
  return edgeWriteTargets(
    tables,
    dialect,
    sql`
      ${edges.graphId} = ${graphId}
            AND ${isOneOfIds(edges.id, bindIds(ids, dialect))}
    `,
    ids.length > 1 ? rowLock : undefined,
    schemaFence,
  );
}

/** `relations` as a statement's own WITH list. */
function withRelations(relations: readonly SQL[]): SQL {
  return relations.length === 0 ?
      sql.empty()
    : sql`WITH ${sql.join([...relations], sql`, `)}`;
}

type ExpectedEdgeIdentity = Readonly<{
  [Component in "kind" | "fromKind" | "fromId" | "toKind" | "toId"]?:
    UpdateEdgeParams[Component] | Placeholder | undefined;
}>;

/** One edge by id, with the kind its caller asserted, if any. */
type EdgeTarget = Readonly<{
  graphId: string;
  id: string;
  kind: string | undefined;
}>;

/**
 * The `AND <column> = ?` conjunction an edge write carries for every immutable
 * identity component its caller ASSERTED (see {@link UpdateEdgeParams}'s
 * `kind` / `fromKind` / `fromId` / `toKind` / `toId`).
 *
 * This is what makes a kind-scoped edge write SELF-VERIFYING: the identity the
 * caller checked and the row the statement mutates are resolved by ONE `WHERE`,
 * in ONE statement, so nothing a concurrent session does between the check and
 * the write can re-point the id at a row that fails an assertion this write
 * made. Kind alone is not sufficient for that: a `hardDelete` + recreate under
 * the SAME kind with DIFFERENT endpoints slips past a kind-only predicate, and
 * an upsert that asserted endpoints would then have written to an edge whose
 * endpoints it never checked.
 *
 * Only ASSERTED components are emitted. A component the caller left undefined
 * is one it made no claim about, and inventing a predicate for it would refuse
 * writes that are legitimate: the node delete cascade states no kind at all
 * because it removes every connected edge whatever its kind, and a plain
 * `update` states kind without endpoints because the collection is kind-scoped
 * and never looked at where the edge points.
 *
 * One owner: every edge write statement that accepts an expected identity
 * builds its predicate here, so `UPDATE`, soft `DELETE`, and hard `DELETE`
 * cannot drift into disagreeing about what "the same edge" means.
 */
function expectedIdentityPredicate(
  tables: Tables,
  expected: ExpectedEdgeIdentity,
): SQL {
  const { edges } = tables;
  const parts = [
    expected.kind === undefined ?
      undefined
    : sql` AND ${edges.kind} = ${expected.kind}`,
    expected.fromKind === undefined ?
      undefined
    : sql` AND ${edges.fromKind} = ${expected.fromKind}`,
    expected.fromId === undefined ?
      undefined
    : sql` AND ${edges.fromId} = ${expected.fromId}`,
    expected.toKind === undefined ?
      undefined
    : sql` AND ${edges.toKind} = ${expected.toKind}`,
    expected.toId === undefined ?
      undefined
    : sql` AND ${edges.toId} = ${expected.toId}`,
  ].filter((part): part is SQL => part !== undefined);
  return parts.length === 0 ? sql.empty() : sql.join(parts, sql``);
}

/** The values an edge update binds. An absent one leaves its clause out. */
export type EdgeUpdateValues = Readonly<{
  props: string;
  timestamp: string;
  graphId: string;
  id: string;
  kind: string | undefined;
  fromKind: string | undefined;
  fromId: string | undefined;
  toKind: string | undefined;
  toId: string | undefined;
  statedLowerBound: string | undefined;
  validTo: string | undefined;
  expectedValidFrom: string | undefined;
  expectedValidTo: string | undefined;
  expectedProps: string | undefined;
}>;

/** What decides an edge update's clauses beside which values are present. */
export type EdgeUpdateShape = Readonly<{
  clearsDeleted: boolean;
  /** Both window columns are rewritten together. */
  restatesWindow: boolean;
  clearsValidTo: boolean;
  /** The caller read SQL NULL in the column, which is not "read nothing". */
  expectsNullValidFrom: boolean;
  expectsNullValidTo: boolean;
}>;

export function edgeUpdateValues(
  params: UpdateEdgeParams,
  timestamp: string,
): EdgeUpdateValues {
  return {
    props: JSON.stringify(params.props),
    timestamp,
    graphId: params.graphId,
    id: params.id,
    kind: params.kind,
    fromKind: params.fromKind,
    fromId: params.fromId,
    toKind: params.toKind,
    toId: params.toId,
    // prettier-ignore
    statedLowerBound: params.validFrom === undefined ? undefined : resolveStatedValidityLowerBound(params.validFrom),
    validTo: params.validTo,
    expectedValidFrom: params.expectedValidFrom ?? undefined,
    expectedValidTo: params.expectedValidTo ?? undefined,
    expectedProps: params.expectedProps,
  };
}

export function edgeUpdateShape(params: UpdateEdgeParams): EdgeUpdateShape {
  return {
    clearsDeleted: params.clearDeleted === true,
    restatesWindow:
      params.clearDeleted === true && params.validFrom !== undefined,
    clearsValidTo: params.clearValidTo === true,
    expectsNullValidFrom: params.expectedValidFrom === EXPECTED_SQL_NULL,
    expectsNullValidTo: params.expectedValidTo === EXPECTED_SQL_NULL,
  };
}

/**
 * Builds an UPDATE query for an edge.
 * Uses raw column names in SET clause.
 */
export function buildUpdateEdge(
  tables: Tables,
  values: Bindable<EdgeUpdateValues>,
  shape: EdgeUpdateShape,
): SQL {
  const { edges } = tables;

  const setParts: SQL[] = [
    sql`${quotedColumn(edges.props)} = ${values.props}`,
    sql`${quotedColumn(edges.updatedAt)} = ${values.timestamp}`,
  ];

  // A resurrection that names `valid_from` is asserting a COMPLETE window, so
  // both endpoints are rewritten together — an omitted `valid_to` reopens the
  // window rather than leaving the tombstoned incarnation's upper bound behind
  // to truncate it. A resurrection that omits `valid_from` keeps the stored
  // window (only an explicit `valid_to` moves), which is what
  // `getOrCreateByEndpoints` relies on when it cardinality-checks the
  // tombstone's own `valid_to`.
  //
  // So this is the one window-writing site in the backend that does NOT stamp:
  // its shape guarantees the caller named a bound, and there is no instant to
  // judge. `edgeUpdateValues` therefore passes the stated value through
  // (`resolveStatedValidityLowerBound`) rather than routing through the stamping
  // owner, which would silently turn "the caller said this" into "the write
  // chose this" on a path where nothing was chosen.
  if (shape.restatesWindow) {
    setParts.push(
      sql`${quotedColumn(edges.validFrom)} = ${sqlNull(values.statedLowerBound)}`,
      sql`${quotedColumn(edges.validTo)} = ${sqlNull(values.validTo)}`,
    );
  } else if (shape.clearsValidTo) {
    setParts.push(sql`${quotedColumn(edges.validTo)} = NULL`);
  } else if (values.validTo !== undefined) {
    setParts.push(sql`${quotedColumn(edges.validTo)} = ${values.validTo}`);
  }

  if (shape.clearsDeleted) {
    setParts.push(sql`${quotedColumn(edges.deletedAt)} = NULL`);
  }

  const setClause = sql.join(setParts, sql`, `);
  const expectedIdentity = expectedIdentityPredicate(tables, values);
  // The bound the CALLER read, when it read one. Not part of the immutable
  // identity above — `valid_from` is mutable — so it is built by the shared
  // NULL-safe helper both entities use; see
  // `UpdateEdgeParams.expectedValidFrom`.
  const expectedValidFrom = expectedValidFromPredicate(
    edges.validFrom,
    shape.expectsNullValidFrom ? EXPECTED_SQL_NULL : values.expectedValidFrom,
  );
  const expectedValidTo = expectedValidFromPredicate(
    edges.validTo,
    shape.expectsNullValidTo ? EXPECTED_SQL_NULL : values.expectedValidTo,
  );
  const expectedProps =
    values.expectedProps === undefined ?
      sql.empty()
    : sql` AND ${edges.props} = ${castBoundValueForColumn(edges.props, values.expectedProps)}`;

  if (shape.clearsDeleted) {
    return sql`
      UPDATE ${edges}
      SET ${setClause}
      WHERE ${edges.graphId} = ${values.graphId}
        AND ${edges.id} = ${values.id}${expectedIdentity}${expectedValidFrom}${expectedValidTo}${expectedProps}
      RETURNING *
    `;
  }

  return sql`
    UPDATE ${edges}
    SET ${setClause}
    WHERE ${edges.graphId} = ${values.graphId}
      AND ${edges.id} = ${values.id}${expectedIdentity}${expectedValidFrom}${expectedValidTo}${expectedProps}
      AND ${edges.deletedAt} IS NULL
    RETURNING *
  `;
}

/** What an update states of the live edge it was planned from. */
type PlannedEdgeRow = Readonly<{
  id: string;
  kind: string;
  fromKind: string;
  fromId: string;
  toKind: string;
  toId: string;
  expectedUpdatedAt: string;
  expectedProps: string;
  /** Absent when the edge has no such bound. */
  expectedValidFrom: string | undefined;
  expectedValidTo: string | undefined;
}>;

export function plannedEdgeRow(existing: EdgeRow): PlannedEdgeRow {
  return {
    id: existing.id,
    kind: existing.kind,
    fromKind: existing.from_kind,
    fromId: existing.from_id,
    toKind: existing.to_kind,
    toId: existing.to_id,
    expectedUpdatedAt: existing.updated_at,
    expectedProps: rowPropsToJsonText(existing.props),
    expectedValidFrom: existing.valid_from,
    expectedValidTo: existing.valid_to,
  };
}

/**
 * Whether an edge is the one an update was planned from. An edge has no
 * version, so one that was rewritten with equal props within the millisecond of
 * its last change is, too. Nothing the update decided depends on the difference.
 */
function isPlannedEdgeRow(
  { edges }: Tables,
  planned: Bindable<PlannedEdgeRow>,
): SQL {
  return sql`
    (
          ${edges.id} = ${planned.id}
          AND ${edges.kind} = ${planned.kind}
          AND ${edges.fromKind} = ${planned.fromKind}
          AND ${edges.fromId} = ${planned.fromId}
          AND ${edges.toKind} = ${planned.toKind}
          AND ${edges.toId} = ${planned.toId}
          AND ${edges.updatedAt} = ${planned.expectedUpdatedAt}
          AND ${edges.props} = ${castBoundValueForColumn(edges.props, planned.expectedProps)}
          ${expectedValidFromPredicate(edges.validFrom, planned.expectedValidFrom ?? EXPECTED_SQL_NULL)}
          ${expectedValidFromPredicate(edges.validTo, planned.expectedValidTo ?? EXPECTED_SQL_NULL)}
        )
  `;
}

/**
 * Replaces the props of one live edge, or deletes it softly when given none, if
 * it is still the planned one and the relation `admission` of the statement
 * around it has a row.
 */
export function buildReviseEdge(
  tables: Tables,
  values: Bindable<
    PlannedEdgeRow &
      Readonly<{
        graphId: string;
        props: string | undefined;
        timestamp: string;
      }>
  >,
  admission: string,
): SQL {
  const { edges } = tables;
  const change =
    values.props === undefined ?
      sql`${quotedColumn(edges.deletedAt)} = ${values.timestamp}`
    : sql`
      ${quotedColumn(edges.props)} = ${values.props},
      ${quotedColumn(edges.updatedAt)} = ${values.timestamp}
    `;
  return sql`
    UPDATE ${edges}
    SET ${change}
    WHERE ${edges.graphId} = ${values.graphId}
      AND ${edges.deletedAt} IS NULL
      AND ${isPlannedEdgeRow(tables, values)}
      AND EXISTS (SELECT 1 FROM ${sql.identifier(admission)})
    RETURNING *
  `;
}

/** The parts of one guarded edge update, for a statement to assemble. */
type GuardedEdgeUpdate = Readonly<{
  /** Defines the relations `update` and `propsOf` read, in order. */
  relations: readonly SQL[];
  /** The `UPDATE … RETURNING *`. */
  update: SQL;
  /** The props the member named by an edge id is about to hold. */
  propsOf: (id: SQL) => SQL;
}>;

/**
 * The new documents of a set of edges as one relation, so that each is bound
 * once however many clauses read it.
 */
function edgePropsInput(
  tables: Tables,
  entries: UpdateEdgePropsBatchParams["entries"],
): Readonly<{ input: SQL; definition: SQL }> {
  const { edges } = tables;
  const input = sql`${sql.identifier("edge_postimages")}`;
  const rows = entries.map(
    ({ id, props }) =>
      sql`(${castBoundValueForColumn(edges.id, id)}, ${castBoundValueForColumn(edges.props, JSON.stringify(props))})`,
  );
  const definition = sql`
    ${input} ("id", "props") AS (
          VALUES ${sql.join(rows, sql`, `)}
        )
  `;
  return { input, definition };
}

/** The binds {@link buildUpdateEdgePropsBatch} spends besides its entries. */
export const UPDATE_EDGE_PROPS_BATCH_FIXED_PARAM_COUNT = 3;
export const UPDATE_EDGE_PROPS_BATCH_PARAMS_PER_ENTRY = 2;

/**
 * Replaces the props of the live edges `entries` names, whose rows the caller
 * already holds. It joins the edges to their new documents, because looking
 * each document up in a subquery would read the whole set once per edge.
 *
 * The graph and the kind reach the edges as columns of that relation, not as
 * constants, for the reason `buildUpdateNodeSet` gives: on a table without
 * fresh statistics PostgreSQL takes a constant graph for a few rows and scans
 * all of it again for every entry.
 */
export function buildUpdateEdgePropsBatch(
  tables: Tables,
  params: UpdateEdgePropsBatchParams,
  timestamp: string,
): SQL {
  const { edges } = tables;
  const { input, definition } = edgePropsInput(tables, params.entries);
  // Named one by one: `*` would also return the joined relation's columns.
  const returned = Object.values(getTableColumns(edges)).map(
    (column) => sql`${column}`,
  );
  const updates = sql`${sql.identifier("edge_updates")}`;
  return sql`
    WITH ${definition},
    ${updates} AS MATERIALIZED (
      SELECT ${castBoundValueForColumn(edges.graphId, params.graphId)} AS "graph_id",
             ${castBoundValueForColumn(edges.kind, params.kind)} AS "kind",
             "id",
             "props"
      FROM ${input}
    )
    UPDATE ${edges}
    SET ${quotedColumn(edges.props)} = ${updates}."props",
        ${quotedColumn(edges.updatedAt)} = ${timestamp}
    FROM ${updates}
    WHERE ${edges.graphId} = ${updates}."graph_id"
      AND ${edges.id} = ${updates}."id"
      AND ${edges.kind} = ${updates}."kind"
      AND ${edges.deletedAt} IS NULL
    RETURNING ${sql.join(returned, sql`, `)}
  `;
}

function guardedEdgeUpdate(
  tables: Tables,
  dialect: SqlDialect,
  entries: readonly AtomicEdgeResolvedUpdateEntry[],
  timestamp: string,
  schemaFence: SchemaWriteFenceParams,
  schemaLockClause: SQL,
  rowLock: RowLockClause | undefined,
): GuardedEdgeUpdate | undefined {
  const { edges, schemaVersions } = tables;
  const first = entries[0];
  if (first === undefined) return undefined;
  const { input, definition: inputDefinition } = edgePropsInput(
    tables,
    entries.map((entry) => ({ id: entry.existing.id, props: entry.props })),
  );
  const propsOf = (id: SQL): SQL =>
    sql`(SELECT ${input}."props" FROM ${input} WHERE ${input}."id" = ${id})`;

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
  const targets = edgeWriteTargetsByIds(
    tables,
    dialect,
    first.existing.graph_id,
    entries.map((entry) => entry.existing.id),
    rowLock,
    sql` AND EXISTS (SELECT 1 FROM "schema_fence")`,
  );
  const plannedRows = entries.map((entry) =>
    isPlannedEdgeRow(tables, plannedEdgeRow(entry.existing)),
  );
  const update = sql`
    UPDATE ${edges}
    SET ${quotedColumn(edges.props)} = ${propsOf(sql`${edges.id}`)},
        ${quotedColumn(edges.updatedAt)} = ${timestamp}
    WHERE ${targets.isTarget}
      AND ${edges.kind} = ${first.existing.kind}
      AND ${edges.deletedAt} IS NULL
      AND (${sql.join(plannedRows, sql` OR `)})
      AND EXISTS (SELECT 1 FROM "schema_fence")
    RETURNING *
  `;
  const relations = [inputDefinition, fence, ...targets.relations];
  return { relations, update, propsOf };
}

/**
 * One guarded set update for distinct, live edge after-images. It updates the
 * members that are still the rows they were planned from, and is only ever run
 * with {@link buildAssertAtomicEdgeMutationPostimages}, which fails the
 * submission when it left one out. So a set is updated whole or not at all.
 *
 * What was read is stated of the UPDATE's own target row and not in a subquery:
 * PostgreSQL READ COMMITTED checks the target again after it waited for another
 * session's write, and would not evaluate an uncorrelated subquery again.
 */
export function buildAtomicEdgeResolvedUpdateBatch(
  tables: Tables,
  dialect: SqlDialect,
  entries: readonly AtomicEdgeResolvedUpdateEntry[],
  timestamp: string,
  schemaFence: SchemaWriteFenceParams,
  schemaLockClause: SQL,
  rowLock?: RowLockClause,
): SQL {
  const guarded = guardedEdgeUpdate(
    tables,
    dialect,
    entries,
    timestamp,
    schemaFence,
    schemaLockClause,
    rowLock,
  );
  if (guarded === undefined) return sql`SELECT 1 WHERE FALSE`;
  return sql`WITH ${sql.join([...guarded.relations], sql`, `)} ${guarded.update}`;
}

/**
 * Terminal database assertion for an atomic resolved edge mutation set.
 * A missing guarded postimage turns the refusal row's NOT NULL kind into the
 * rollback sentinel; its duplicate primary key independently refuses the row
 * when the first input still exists, and it carries no document. A stale schema fence is diagnosed by the
 * Store after the same sentinel rolls the program back. `returned` is what
 * {@link buildVerifiedEdgeResolvedUpdate} asserts over: the rows its own write
 * returned, against the documents that write was given.
 */
export function buildAssertAtomicEdgeMutationPostimages(
  tables: Tables,
  creates: readonly InsertEdgeParams[],
  updates: readonly AtomicEdgeResolvedUpdateEntry[],
  timestamp: string,
  schemaFence: SchemaWriteFenceParams,
  returned?: Readonly<{ rows: SQL; propsOf: GuardedEdgeUpdate["propsOf"] }>,
): SQL {
  const { edges, schemaVersions } = tables;
  const rowColumn = (column: AnyColumn): SQL =>
    returned === undefined ?
      sql`${column}`
    : sql`${returned.rows}.${quotedColumn(column)}`;
  const boundProps = (propsJson: string): SQL =>
    castBoundValueForColumn(edges.props, propsJson);
  const entries = [
    ...creates.map((params) => {
      const postimage = atomicEdgeCreatePostimage(params, timestamp);
      return { ...postimage, props: boundProps(postimage.propsJson) };
    }),
    ...updates.map((entry) => ({
      ...atomicEdgeUpdatePostimage(entry, timestamp),
      props:
        returned === undefined ?
          boundProps(JSON.stringify(entry.props))
        : returned.propsOf(sql`${entry.existing.id}`),
    })),
  ];
  const first = entries[0];
  if (first === undefined) return sql`SELECT 1 WHERE FALSE`;
  const expectedRows = entries.map(
    (entry) => sql`
      (
            ${rowColumn(edges.id)} = ${entry.id}
            AND ${rowColumn(edges.kind)} = ${entry.kind}
            AND ${rowColumn(edges.fromKind)} = ${entry.fromKind}
            AND ${rowColumn(edges.fromId)} = ${entry.fromId}
            AND ${rowColumn(edges.toKind)} = ${entry.toKind}
            AND ${rowColumn(edges.toId)} = ${entry.toId}
            AND ${rowColumn(edges.props)} = ${entry.props}
            AND ${rowColumn(edges.updatedAt)} = ${entry.updatedAt}
          )
    `,
  );

  // Rows the write itself returned carry its own fence's verdict.
  const staleFenceRefusal =
    returned === undefined ?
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
    INSERT INTO ${edges} (${edgeColumnList(edges)})
    SELECT
      ${first.graphId},
      ${first.id},
      NULL,
      ${first.fromKind},
      ${first.fromId},
      ${first.toKind},
      ${first.toId},
      ${castBoundValueForColumn(edges.props, "{}")},
      ${sqlNull(first.matchIdentityName)},
      ${sqlNull(first.matchIdentityKey)},
      ${castBoundValueForColumn(edges.validFrom, sqlNull(first.storedLowerBound))},
      ${castBoundValueForColumn(edges.validTo, sqlNull(first.storedUpperBound))},
      ${castBoundValueForColumn(edges.createdAt, first.createdAt)},
      ${castBoundValueForColumn(edges.updatedAt, first.updatedAt)}
    WHERE ${staleFenceRefusal} (
        SELECT COUNT(*)
        FROM ${returned?.rows ?? edges}
        WHERE ${rowColumn(edges.graphId)} = ${first.graphId}
          AND ${rowColumn(edges.deletedAt)} IS NULL
          AND (${sql.join(expectedRows, sql` OR `)})
      ) <> ${entries.length}
  `;
}

/**
 * The guarded edge update, its postimage assertion and its read of the rows as
 * ONE statement: the edge twin of `buildVerifiedNodeResolvedUpdate`.
 */
export function buildVerifiedEdgeResolvedUpdate(
  tables: Tables,
  dialect: SqlDialect,
  entries: readonly AtomicEdgeResolvedUpdateEntry[],
  timestamp: string,
  schemaFence: SchemaWriteFenceParams,
  schemaLockClause: SQL,
  rowLock?: RowLockClause,
): SQL | undefined {
  if (!DIALECT_WRITES_IN_CTE[dialect]) return undefined;
  const guarded = guardedEdgeUpdate(
    tables,
    dialect,
    entries,
    timestamp,
    schemaFence,
    schemaLockClause,
    rowLock,
  );
  if (guarded === undefined) return undefined;
  const { relations, update, propsOf } = guarded;
  return verifiedWriteStatement(tables, relations, update, (writtenRows) =>
    buildAssertAtomicEdgeMutationPostimages(
      tables,
      [],
      entries,
      timestamp,
      schemaFence,
      { rows: writtenRows, propsOf },
    ),
  );
}

/** Reads the asserted rows only while the same schema fence remains current. */
export function buildReadAtomicEdgeMutationPostimages(
  tables: Tables,
  graphId: string,
  ids: readonly string[],
  schemaFence: SchemaWriteFenceParams,
): SQL {
  const { edges, schemaVersions } = tables;
  return sql`
    SELECT ${edges}.*
    FROM ${edges}
    CROSS JOIN ${schemaVersions}
    WHERE ${edges.graphId} = ${graphId}
      AND ${edges.id} IN (${sql.join(
        ids.map((id) => sql`${id}`),
        sql`, `,
      )})
      AND ${schemaVersions.graphId} = ${schemaFence.graphId}
      AND ${schemaVersions.version} = ${schemaFence.expectedVersion}
      AND ${schemaVersions.isActive} = TRUE
  `;
}

/**
 * Builds a soft DELETE query for an edge (sets deleted_at).
 * Uses raw column name in SET clause.
 */
export function buildDeleteEdge(
  tables: Tables,
  params: Bindable<EdgeTarget>,
  timestamp: string | Placeholder,
): SQL {
  const { edges } = tables;

  return sql`
    UPDATE ${edges}
    SET ${quotedColumn(edges.deletedAt)} = ${timestamp}
    WHERE ${edges.graphId} = ${params.graphId}
      AND ${edges.id} = ${params.id}${expectedIdentityPredicate(tables, { kind: params.kind })}
      AND ${edges.deletedAt} IS NULL
  `;
}

/**
 * Builds one soft-delete UPDATE covering a batch of edge ids. Matches
 * {@link buildDeleteEdge} semantics per row (idempotent via the
 * `deleted_at IS NULL` guard); the caller chunks ids to the bind budget.
 */
export function buildDeleteEdgesBatch(
  tables: Tables,
  dialect: SqlDialect,
  params: DeleteEdgesBatchParams,
  timestamp: string,
  rowLock?: RowLockClause,
): SQL {
  const { edges } = tables;
  const targets = edgeWriteTargetsByIds(
    tables,
    dialect,
    params.graphId,
    params.ids,
    rowLock,
  );

  return sql`
    ${withRelations(targets.relations)}
    UPDATE ${edges}
    SET ${quotedColumn(edges.deletedAt)} = ${timestamp}
    WHERE ${targets.isTarget}${expectedIdentityPredicate(tables, { kind: params.kind })}
      AND ${edges.deletedAt} IS NULL
  `;
}

/**
 * Builds one closed, schema-fenced edge soft-delete statement.
 *
 * A foreign-kind row deliberately assigns NULL to the NOT NULL kind column,
 * aborting this statement and every earlier native-program chunk. A stale
 * fence selects no rows, preserving the side-effect-free zero-row sentinel.
 */
export function buildAtomicEdgeDeleteBatchWithSchemaFence(
  tables: Tables,
  dialect: SqlDialect,
  input: AtomicEdgeDeleteBatchInput,
  timestamp: string,
  schemaLockClause: SQL,
  rowLock?: RowLockClause,
): SQL {
  const { edges, schemaVersions } = tables;
  const targets = edgeWriteTargetsByIds(
    tables,
    dialect,
    input.graphId,
    input.ids,
    rowLock,
    sql` AND EXISTS (SELECT 1 FROM "schema_fence")`,
  );

  return sql`
    WITH "schema_fence" AS (
      SELECT ${schemaVersions.version}
      FROM ${schemaVersions}
      WHERE ${schemaVersions.graphId} = ${input.schemaFence.graphId}
        AND ${schemaVersions.version} = ${input.schemaFence.expectedVersion}
        AND ${schemaVersions.isActive} = TRUE
      ${schemaLockClause}
    )${sql.join(
      targets.relations.map((relation) => sql`, ${relation}`),
      sql.empty(),
    )}
    UPDATE ${edges}
    SET ${quotedColumn(edges.deletedAt)} = CASE
          WHEN ${edges.kind} = ${input.expectedKind} THEN ${timestamp}
          ELSE ${edges.deletedAt}
        END,
        ${quotedColumn(edges.kind)} = CASE
          WHEN ${edges.kind} = ${input.expectedKind} THEN ${edges.kind}
          ELSE NULL
        END
    WHERE ${targets.isTarget}
      AND EXISTS (SELECT 1 FROM "schema_fence")
      AND (${edges.deletedAt} IS NULL OR ${edges.kind} <> ${input.expectedKind})
    RETURNING ${edges.id}
  `;
}

/**
 * The guarded edge delete and the schema fence probe as ONE statement, for a
 * delete of one chunk: see {@link fencedDeleteStatement}. `undefined` for a
 * dialect that cannot place a write inside a `WITH`.
 */
export function buildFencedEdgeDelete(
  tables: Tables,
  dialect: SqlDialect,
  input: AtomicEdgeDeleteBatchInput,
  timestamp: string,
  schemaLockClause: SQL,
  rowLock?: RowLockClause,
): SQL | undefined {
  if (!DIALECT_WRITES_IN_CTE[dialect]) return undefined;
  return fencedDeleteStatement(
    tables,
    buildAtomicEdgeDeleteBatchWithSchemaFence(
      tables,
      dialect,
      input,
      timestamp,
      schemaLockClause,
      rowLock,
    ),
    buildSchemaFenceProbe(tables, input.schemaFence, schemaLockClause),
  );
}

/**
 * Builds one hard DELETE covering a batch of edge ids. Matches
 * {@link buildHardDeleteEdge} semantics per row, returning the id of every
 * row it removed; the caller chunks ids to the bind budget.
 */
export function buildHardDeleteEdgesBatch(
  tables: Tables,
  dialect: SqlDialect,
  params: DeleteEdgesBatchParams,
  rowLock?: RowLockClause,
): SQL {
  const { edges } = tables;
  const targets = edgeWriteTargetsByIds(
    tables,
    dialect,
    params.graphId,
    params.ids,
    rowLock,
  );

  return sql`
    ${withRelations(targets.relations)}
    DELETE FROM ${edges}
    WHERE ${targets.isTarget}${expectedIdentityPredicate(tables, { kind: params.kind })}
    RETURNING ${edges.id}
  `;
}

/**
 * Builds a hard DELETE query for an edge (permanent removal), returning the
 * removed row's id — no row when the statement matched none.
 */
export function buildHardDeleteEdge(
  tables: Tables,
  params: Bindable<EdgeTarget>,
): SQL {
  const { edges } = tables;

  return sql`
    DELETE FROM ${edges}
    WHERE ${edges.graphId} = ${params.graphId}
      AND ${edges.id} = ${params.id}${expectedIdentityPredicate(tables, { kind: params.kind })}
    RETURNING ${edges.id}
  `;
}

/**
 * Builds a hard DELETE query for all edges connected to a node (permanent removal).
 * Deletes edges where the node appears as either source or target, and returns
 * the ids of the rows it removed, which are the edges whose claims the cascade
 * releases.
 */
export function buildHardDeleteEdgesByNode(
  tables: Tables,
  dialect: SqlDialect,
  graphId: string,
  nodeKind: string,
  nodeId: string,
  rowLock?: RowLockClause,
): SQL {
  return hardDeleteEdgesWhere(
    tables,
    dialect,
    edgeAtEitherEndpoint(tables.edges, {
      graphId,
      kind: nodeKind,
      id: nodeId,
    }),
    rowLock,
  );
}

/**
 * Removes the edges matching `condition`, whose endpoints never change, and
 * returns their ids.
 */
function hardDeleteEdgesWhere(
  tables: Tables,
  dialect: SqlDialect,
  condition: SQL,
  rowLock: RowLockClause | undefined,
): SQL {
  const { edges } = tables;
  const targets = edgeWriteTargets(tables, dialect, condition, rowLock);
  return sql`
    ${withRelations(targets.relations)}
    DELETE FROM ${edges}
    WHERE ${targets.isTarget}
    RETURNING ${edges.id}
  `;
}

/**
 * The either-endpoint predicate over a SET of one kind's nodes: an edge whose
 * source or target is one of `nodeIds` of `nodeKind`, of any edge kind.
 * Binds the graph id, then the kind and the id list once per endpoint arm.
 */
function edgeAtEitherEndpointOfNodes(
  edges: Tables["edges"],
  graphId: string,
  nodeKind: string,
  nodeIds: readonly string[],
): SQL {
  const idList = sql.join(
    nodeIds.map((id) => sql`${id}`),
    sql`, `,
  );
  return sql`
    ${edges.graphId} = ${graphId}
          AND (
            (${edges.fromKind} = ${nodeKind} AND ${edges.fromId} IN (${idList}))
            OR (${edges.toKind} = ${nodeKind} AND ${edges.toId} IN (${idList}))
          )
  `;
}

/**
 * Builds a hard DELETE for every edge incident to one bind-budget chunk of a
 * kind's nodes — either endpoint, any edge kind, live or tombstoned —
 * returning the id of every row it removed.
 */
export function buildHardDeleteEdgesByNodes(
  tables: Tables,
  dialect: SqlDialect,
  graphId: string,
  nodeKind: string,
  nodeIds: readonly string[],
  rowLock?: RowLockClause,
): SQL {
  return hardDeleteEdgesWhere(
    tables,
    dialect,
    edgeAtEitherEndpointOfNodes(tables.edges, graphId, nodeKind, nodeIds),
    rowLock,
  );
}

/**
 * Builds a query for every live edge, of any edge kind, with either endpoint
 * among one bind-budget chunk of a kind's nodes. An edge between two listed
 * nodes appears once.
 */
export function buildFindEdgesConnectedToNodes(
  tables: Tables,
  params: FindEdgesConnectedToNodesParams,
  nodeIds: readonly string[],
): SQL {
  const { edges } = tables;

  return sql`
    SELECT * FROM ${edges}
    WHERE ${edgeAtEitherEndpointOfNodes(edges, params.graphId, params.nodeKind, nodeIds)}
      AND ${edges.deletedAt} IS NULL
  `;
}

/**
 * Builds a query to count edges at one endpoint (the source or the target).
 */
export function buildCountEdgesAtEndpoint(
  tables: Tables,
  params: CountEdgesAtEndpointParams,
): SQL {
  const { edges } = tables;
  const kindColumn = params.endpoint === "from" ? edges.fromKind : edges.toKind;
  const idColumn = params.endpoint === "from" ? edges.fromId : edges.toId;

  const activeTerm =
    params.activeOnly ? sql`\n      AND ${edges.validTo} IS NULL` : sql``;

  return sql`
    SELECT COUNT(*) as count FROM ${edges}
    WHERE ${edges.graphId} = ${params.graphId}
      AND ${edges.kind} = ${params.edgeKind}
      AND ${kindColumn} = ${params.endpointKind}
      AND ${idColumn} = ${params.endpointId}
      AND ${edges.deletedAt} IS NULL${activeTerm}
  `;
}

/**
 * Builds a query to check if an edge exists between two nodes.
 */
export function buildEdgeExistsBetween(
  tables: Tables,
  params: EdgeExistsBetweenParams,
): SQL {
  const { edges } = tables;

  return sql`
    SELECT 1 FROM ${edges}
    WHERE ${edges.graphId} = ${params.graphId}
      AND ${edges.kind} = ${params.edgeKind}
      AND ${edges.fromKind} = ${params.fromKind}
      AND ${edges.fromId} = ${params.fromId}
      AND ${edges.toKind} = ${params.toKind}
      AND ${edges.toId} = ${params.toId}
      AND ${edges.deletedAt} IS NULL
    LIMIT 1
  `;
}

/**
 * Builds a query to find all edges connected to a node.
 */
export function buildFindEdgesConnectedTo(
  tables: Tables,
  params: Bindable<FindEdgesConnectedToParams>,
): SQL {
  const { edges } = tables;

  return sql`
    SELECT * FROM ${edges}
    WHERE ${edges.graphId} = ${params.graphId}
      AND ${edges.deletedAt} IS NULL
      AND ${edges.fromKind} = ${params.nodeKind}
      AND ${edges.fromId} = ${params.nodeId}
    UNION ALL
    SELECT * FROM ${edges}
    WHERE ${edges.graphId} = ${params.graphId}
      AND ${edges.deletedAt} IS NULL
      AND ${edges.toKind} = ${params.nodeKind}
      AND ${edges.toId} = ${params.nodeId}
      AND NOT (
        ${edges.fromKind} = ${params.nodeKind}
        AND ${edges.fromId} = ${params.nodeId}
      )
  `;
}
