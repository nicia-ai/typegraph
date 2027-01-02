/**
 * The closed node-delete program on an engine with row locks, for nodes whose
 * delete behavior is `restrict`.
 *
 * At READ COMMITTED every statement reads from its own snapshot, so the program
 * is split where it needs a second one. The first statement locks the live rows
 * its ids name and tombstones exactly those. The rest runs from a snapshot taken
 * after the locks were granted: it sees every edge an endpoint-locked writer
 * committed while the first statement waited, and refuses when one names a node
 * the first statement tombstoned. An id with no live row in the first snapshot
 * stays untouched, however soon another transaction creates it: this program
 * holds no lock on such a row and cannot see an unsettled edge that names it.
 *
 * The second statement knows the first one's rows by their deletion time. That
 * is not unique: a provenance close tombstones a node and keeps its edges, so a
 * node closed in the same millisecond looks like a refused delete. The executor
 * tells the two apart after the rollback and runs again with another time.
 *
 * `specs/NodeDelete.tla` models the protocol.
 */
import { type AnyColumn, type SQL, sql, type SQLWrapper } from "drizzle-orm";

import { type AtomicNodeDeleteBatchInput } from "../../capabilities/atomic-mutation-program";
import {
  statementFormsOf,
  type StatementTarget,
} from "../../capabilities/statement-forms";
import type { SqlDialect } from "../../types";
import {
  buildAtomicDeletedNodeClaimReleaseWithSchemaFence,
  SCHEMA_FENCE_ALIAS,
  schemaFenceCte,
} from "./atomic-node-claims";
import { buildLockNodeIds } from "./nodes";
import { buildSchemaFenceProbe } from "./schema";
import { quotedColumn, type RowLockClause, type Tables } from "./shared";
import { statementRelationNames } from "./statement-relation-names";

function idList(ids: readonly string[]): SQL {
  return sql.join(
    ids.map((id) => sql`${id}`),
    sql`, `,
  );
}

/** Bind parameters {@link buildTombstoneLockedNodes} uses beside its ids. */
export const TOMBSTONE_LOCKED_NODES_FIXED_PARAM_COUNT = 7;
/** Times {@link buildTombstoneLockedNodes} binds each id. */
export const TOMBSTONE_LOCKED_NODES_PARAMS_PER_ID = 2;

/**
 * Locks the live rows among `ids` in id order and tombstones exactly the rows
 * it locked, returning their ids. The schema fence is its first acquisition,
 * preserving the store's lock order (schema fence, then row work).
 *
 * The lock is not the UPDATE's own: that is `FOR NO KEY UPDATE`, which does not
 * exclude the `FOR KEY SHARE` an unsettled edge write holds on its endpoints.
 * The UPDATE repeats the ids so that it finds the rows by key whatever the
 * planner expects of the locked set.
 */
export function buildTombstoneLockedNodes(
  tables: Tables,
  dialect: SqlDialect,
  input: AtomicNodeDeleteBatchInput,
  timestamp: string,
  schemaLockClause: SQL,
  rowLock: RowLockClause,
): SQL {
  const { nodes } = tables;
  const locked = sql.identifier(
    statementRelationNames(tables, ["tg_locked_nodes"]).tg_locked_nodes,
  );
  return sql`
    WITH ${schemaFenceCte(tables, input.schemaFence, schemaLockClause)},
    ${locked} AS (${buildLockNodeIds(
      tables,
      dialect,
      input.graphId,
      input.kind,
      input.ids,
      rowLock,
      sql`${nodes.deletedAt} IS NULL AND EXISTS (SELECT 1 FROM ${sql.identifier(SCHEMA_FENCE_ALIAS)})`,
    )})
    ${buildTombstoneOf(tables, input, timestamp, locked)}
  `;
}

/** Tombstones the nodes of the relation `locked`, and returns their ids. */
export function buildTombstoneOf(
  tables: Tables,
  input: AtomicNodeDeleteBatchInput,
  timestamp: string,
  locked: SQLWrapper,
): SQL {
  const { nodes } = tables;
  return sql`
    UPDATE ${nodes}
    SET ${quotedColumn(nodes.deletedAt)} = ${timestamp}
    WHERE ${nodes.graphId} = ${input.graphId}
      AND ${nodes.kind} = ${input.kind}
      AND ${nodes.id} IN (${idList(input.ids)})
      AND ${nodes.id} IN (SELECT ${locked}.${quotedColumn(nodes.id)} FROM ${locked})
      AND ${nodes.deletedAt} IS NULL
    RETURNING ${nodes.id}
  `;
}

/** Bind parameters {@link buildNodeDeleteRestriction} uses beside its ids. */
export const NODE_DELETE_RESTRICTION_FIXED_PARAM_COUNT = 7;
/** Times {@link buildNodeDeleteRestriction} binds each id. */
export const NODE_DELETE_RESTRICTION_PARAMS_PER_ID = 3;

/**
 * Refuses the program when a live edge names a node it tombstoned, by assigning
 * NULL to the NOT NULL props column, which aborts everything before it. The
 * timestamp binds the check to rows this program changed, or to one another
 * writer closed at the same time (see the module comment).
 *
 * The connected ids are found once for the whole batch, not for each node, so
 * the check costs in proportion to the ids. PostgreSQL expects few nodes with
 * this deletion time, and would look for every id's edges again for each node if
 * the relation were not materialized.
 */
export function buildNodeDeleteRestriction(
  tables: Tables,
  input: AtomicNodeDeleteBatchInput,
  timestamp: string,
): SQL {
  const { edges, nodes } = tables;
  const ids = idList(input.ids);
  const connected = (kind: AnyColumn, id: AnyColumn): SQL => sql`
    SELECT ${id} FROM ${edges}
        WHERE ${edges.graphId} = ${input.graphId}
          AND ${edges.deletedAt} IS NULL
          AND ${kind} = ${input.kind}
          AND ${id} IN (${ids})
  `;
  const connectedIds = sql.identifier(
    statementRelationNames(tables, ["tg_connected_ids"]).tg_connected_ids,
  );
  return sql`
    WITH ${connectedIds}(id) AS MATERIALIZED (
      ${connected(edges.fromKind, edges.fromId)}
      UNION ALL
      ${connected(edges.toKind, edges.toId)}
    )
    UPDATE ${nodes}
    SET ${quotedColumn(nodes.props)} = NULL
    WHERE ${nodes.graphId} = ${input.graphId}
      AND ${nodes.kind} = ${input.kind}
      AND ${nodes.id} IN (${ids})
      AND ${nodes.deletedAt} = ${timestamp}
      AND ${nodes.id} IN (SELECT ${connectedIds}.id FROM ${connectedIds})
  `;
}

/** The one row a {@link buildNodeDeleteCompletion} returns. */
export type NodeDeleteCompletionRow = Readonly<{ fence_matched: boolean }>;

/**
 * Everything after the tombstones of a one-chunk delete as ONE statement: the
 * restriction, the release of the claims the tombstoned rows owned, and the
 * schema fence probe, which tells a delete that found nothing from one its
 * fence refused. `undefined` for a dialect that cannot place a write inside a
 * `WITH`; the program then sends the three separately.
 */
export function buildNodeDeleteCompletion(
  tables: Tables,
  target: StatementTarget,
  input: AtomicNodeDeleteBatchInput,
  timestamp: string,
  schemaLockClause: SQL,
): SQL | undefined {
  if (!statementFormsOf(target).writesInWith) return undefined;
  const names = statementRelationNames(tables, [
    "tg_restriction",
    "tg_claim_release",
    "tg_fence_probe",
  ]);
  const probe = sql.identifier(names.tg_fence_probe);
  return sql`
    WITH ${sql.identifier(names.tg_restriction)} AS (${buildNodeDeleteRestriction(tables, input, timestamp)}),
    ${sql.identifier(names.tg_claim_release)} AS (${buildAtomicDeletedNodeClaimReleaseWithSchemaFence(
      tables,
      {
        graphId: input.graphId,
        kind: input.kind,
        ids: input.ids,
        timestamp,
      },
      input.schemaFence,
      schemaLockClause,
    )}),
    ${probe} AS (${buildSchemaFenceProbe(tables, input.schemaFence, schemaLockClause)})
    SELECT EXISTS (SELECT 1 FROM ${probe}) AS "fence_matched"
  `;
}
