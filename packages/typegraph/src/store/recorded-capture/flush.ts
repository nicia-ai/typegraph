import { type BATCH_POINT_READ } from "../../backend/capabilities/bundle-registry";
import { type BundleVerdictOf } from "../../backend/capabilities/resolve";
import { dispatch, type StatementSource } from "../../backend/statements";
import {
  type EdgeRow,
  type HardDeleteNodeParams,
  type NodeRow,
} from "../../backend/types";
import { RECORDED_MAX_REVISION } from "../../core/temporal";
import { IDENTITY_ASSERTION_COLUMNS } from "../../identity/historical-sql";
import { type IdentityAssertionStorageRow } from "../../identity/storage-types";
import {
  encodeIdentityTransitionRow,
  IDENTITY_TRANSITION_COLUMNS,
  identityTransitionIdSequence,
  type IdentityTransitionNote,
  withIdentityTransitionLogRelations,
} from "../../identity/transition-log";
import { sqlValueList } from "../../query/compiler/predicate-utils";
import { type SqlSchema } from "../../query/compiler/schema";
import { sql, type SqlFragment } from "../../query/sql-fragment";
import {
  asCompiledSelectSql,
  asCompiledWriteRowsSql,
} from "../../query/sql-intent";
import { chunk } from "../../utils/array";
import { isPresent } from "../../utils/presence";
import { getEdgeRowsByIds } from "../edge-fetch";
import { getNodeRowsByIds } from "../node-fetch";
import type { OperationBackend } from "../operation-scope";
import { allocateRecordedCommit } from "./clock";
import { executeStatement } from "./guards";
import {
  insertRecordedEdgeRows,
  insertRecordedIdentityAssertionRows,
  insertRecordedNodeRows,
  recordedEdgeChunkSize,
  recordedIdentityAssertionChunkSize,
  recordedIdentityTransitionChunkSize,
  type RecordedInsert,
  recordedNodeChunkSize,
  type RecordedOperation,
} from "./relations";

export type TouchedNode = Readonly<{
  entity: "node";
  graphId: string;
  kind: string;
  id: string;
  // The after-image returned by the live write, when it returned one. Carried so
  // flush can build the recorded row without re-reading a row the write already
  // handed back. Absent for writes that return no row.
  afterImage?: NodeRow | undefined;
}>;

export type TouchedEdge = Readonly<{
  entity: "edge";
  graphId: string;
  id: string;
  afterImage?: EdgeRow | undefined;
}>;

export type TouchedIdentityAssertion = Readonly<{
  entity: "identity";
  graphId: string;
  id: string;
  afterImage?: IdentityAssertionStorageRow | undefined;
}>;

export type TouchedEntity =
  TouchedNode | TouchedEdge | TouchedIdentityAssertion;

type IdRow = Readonly<{ id: string }>;
type ClosedRow = Readonly<{ id: string; deleted_at: unknown }>;

export function entityKey(entity: TouchedEntity): string {
  switch (entity.entity) {
    case "node": {
      return `node\u0000${entity.graphId}\u0000${entity.kind}\u0000${entity.id}`;
    }
    case "edge": {
      return `edge\u0000${entity.graphId}\u0000${entity.id}`;
    }
    case "identity": {
      return `identity\u0000${entity.graphId}\u0000${entity.id}`;
    }
  }
}

/**
 * Closes every open recorded interval for the given ids in one statement and
 * returns, per id, whether the row it just closed was a soft-delete tombstone.
 */
async function closeOpenReturning(
  target: StatementSource,
  table: SqlFragment,
  graphId: string,
  ids: readonly string[],
  recordedRevision: number,
  kind?: string,
): Promise<ReadonlyMap<string, boolean>> {
  const kindFilter = kind === undefined ? sql`` : sql`AND kind = ${kind}`;
  const rows = await dispatch<ClosedRow>(
    target,
    "execute",
    asCompiledWriteRowsSql(sql`
      UPDATE ${table}
      SET recorded_to = ${recordedRevision}
      WHERE graph_id = ${graphId}
        ${kindFilter}
        AND recorded_to = ${RECORDED_MAX_REVISION}
        AND id IN (${sqlValueList(ids)})
      RETURNING id, deleted_at
    `),
  );
  return new Map(rows.map((row) => [row.id, isPresent(row.deleted_at)]));
}

function recordedOp(
  hadOpenRow: boolean,
  priorRowWasTombstone: boolean,
  after: Readonly<{ deleted_at: string | undefined }>,
): RecordedOperation {
  if (isPresent(after.deleted_at)) return "delete";
  if (!hadOpenRow || priorRowWasTombstone) return "create";
  return "update";
}

function groupNodesByKind(
  entities: readonly TouchedNode[],
): ReadonlyMap<string, TouchedNode[]> {
  const byKind = new Map<string, TouchedNode[]>();
  for (const entity of entities) {
    const group = byKind.get(entity.kind) ?? [];
    group.push(entity);
    byKind.set(entity.kind, group);
  }
  return byKind;
}

async function resolveAfterImages<Row>(
  entities: readonly Readonly<{ id: string; afterImage?: Row | undefined }>[],
  readMissing: (ids: readonly string[]) => Promise<ReadonlyMap<string, Row>>,
): Promise<ReadonlyMap<string, Row>> {
  const afterById = new Map<string, Row>();
  const needRead: string[] = [];
  for (const entity of entities) {
    if (entity.afterImage === undefined) {
      needRead.push(entity.id);
    } else {
      afterById.set(entity.id, entity.afterImage);
    }
  }
  if (needRead.length > 0) {
    for (const [id, row] of await readMissing(needRead)) afterById.set(id, row);
  }
  return afterById;
}

function recordedInsertsFor<
  Row extends Readonly<{ id: string; deleted_at: string | undefined }>,
>(
  afterById: ReadonlyMap<string, Row>,
  closed: ReadonlyMap<string, boolean>,
): readonly RecordedInsert<Row>[] {
  return [...afterById.values()].map((row) => ({
    row,
    operation: recordedOp(closed.has(row.id), closed.get(row.id) ?? false, row),
  }));
}

export async function flushNodes(
  target: OperationBackend,
  batchPointRead: BundleVerdictOf<typeof BATCH_POINT_READ>,
  schema: SqlSchema,
  graphId: string,
  entities: readonly TouchedNode[],
  recordedRevision: number,
): Promise<void> {
  const chunkSize = recordedNodeChunkSize({
    capabilities: target.capabilities,
  });
  for (const [kind, group] of groupNodesByKind(entities)) {
    for (const entityChunk of chunk(group, chunkSize)) {
      const ids = entityChunk.map((entity) => entity.id);
      const closed = await closeOpenReturning(
        target,
        schema.recordedNodesTable,
        graphId,
        ids,
        recordedRevision,
        kind,
      );
      const afterById = await resolveAfterImages(entityChunk, (missing) =>
        getNodeRowsByIds(target, batchPointRead, graphId, kind, missing),
      );
      await insertRecordedNodeRows(
        target,
        schema.recordedNodesTable,
        recordedInsertsFor(afterById, closed),
        recordedRevision,
      );
    }
  }
}

export async function flushEdges(
  target: OperationBackend,
  batchPointRead: BundleVerdictOf<typeof BATCH_POINT_READ>,
  schema: SqlSchema,
  graphId: string,
  entities: readonly TouchedEdge[],
  recordedRevision: number,
): Promise<void> {
  const chunkSize = recordedEdgeChunkSize({
    capabilities: target.capabilities,
  });
  for (const entityChunk of chunk(entities, chunkSize)) {
    const ids = entityChunk.map((entity) => entity.id);
    const closed = await closeOpenReturning(
      target,
      schema.recordedEdgesTable,
      graphId,
      ids,
      recordedRevision,
    );
    const afterById = await resolveAfterImages(entityChunk, (missing) =>
      getEdgeRowsByIds(target, batchPointRead, graphId, missing),
    );
    await insertRecordedEdgeRows(
      target,
      schema.recordedEdgesTable,
      recordedInsertsFor(afterById, closed),
      recordedRevision,
    );
  }
}

async function getIdentityAssertionRowsByIds(
  target: StatementSource,
  schema: SqlSchema,
  graphId: string,
  ids: readonly string[],
): Promise<ReadonlyMap<string, IdentityAssertionStorageRow>> {
  if (ids.length === 0) return new Map();
  const rows = await dispatch<IdentityAssertionStorageRow>(
    target,
    "execute",
    asCompiledSelectSql(sql`
      SELECT ${IDENTITY_ASSERTION_COLUMNS}
      FROM ${schema.identityAssertionsTable}
      WHERE graph_id = ${graphId}
        AND id IN (${sqlValueList(ids)})
    `),
  );
  return new Map(rows.map((row) => [row.id, row] as const));
}

export async function flushIdentityAssertions(
  target: OperationBackend,
  schema: SqlSchema,
  graphId: string,
  entities: readonly TouchedIdentityAssertion[],
  recordedRevision: number,
): Promise<void> {
  if (entities.length === 0) return;
  const chunkSize = recordedIdentityAssertionChunkSize({
    capabilities: target.capabilities,
  });
  for (const entityChunk of chunk(entities, chunkSize)) {
    const ids = entityChunk.map((entity) => entity.id);
    const closed = await closeOpenReturning(
      target,
      schema.recordedIdentityAssertionsTable,
      graphId,
      ids,
      recordedRevision,
    );
    const afterById = await resolveAfterImages(entityChunk, (missing) =>
      getIdentityAssertionRowsByIds(target, schema, graphId, missing),
    );
    // A hard deletion closes the prior recorded row without leaving a current
    // after-image; the insert below is then empty and the UPDATE above is the
    // complete capture.
    await insertRecordedIdentityAssertionRows(
      target,
      schema.recordedIdentityAssertionsTable,
      recordedInsertsFor(afterById, closed),
      recordedRevision,
    );
  }
}

/**
 * Flushes buffered identity-transition notes to the append-only transition
 * log. Unlike the node/edge/identity-assertion relations, this relation has
 * no prior open row to close and no `op` classification — a transition is
 * pure history from the moment it exists, so this is a plain chunked INSERT.
 */
export async function flushIdentityTransitions(
  target: OperationBackend,
  schema: SqlSchema,
  graphId: string,
  notes: readonly IdentityTransitionNote[],
  revision: number,
  recordedAt: string,
): Promise<void> {
  if (notes.length === 0) return;
  const chunkSize = recordedIdentityTransitionChunkSize({
    capabilities: target.capabilities,
  });
  // Ids that sort in recording order, so the readers' (revision, id) order
  // lists the transitions of one flush the way they were noted.
  const transitionIdAt = identityTransitionIdSequence();
  const rows = notes.map((note, position) =>
    encodeIdentityTransitionRow(
      note,
      revision,
      recordedAt,
      transitionIdAt(position),
    ),
  );
  for (const values of chunk(rows, chunkSize)) {
    await withIdentityTransitionLogRelations(
      schema,
      target.dialect,
      "capture-flush",
      executeStatement(
        target,
        sql`
          INSERT INTO ${schema.identityTransitionsTable} (${IDENTITY_TRANSITION_COLUMNS})
          VALUES ${sql.join(values, sql`, `)}
        `,
      ),
    );
  }
}

async function closeOpenByKind(
  target: StatementSource,
  table: SqlFragment,
  graphId: string,
  kind: string,
  recordedRevision: number,
): Promise<void> {
  await executeStatement(
    target,
    sql`
      UPDATE ${table}
      SET recorded_to = ${recordedRevision}
      WHERE graph_id = ${graphId}
        AND kind = ${kind}
        AND recorded_to = ${RECORDED_MAX_REVISION}
    `,
  );
}

async function closeOpenEdgesByNodeKind(
  target: StatementSource,
  schema: SqlSchema,
  graphId: string,
  nodeKind: string,
  recordedRevision: number,
): Promise<void> {
  await executeStatement(
    target,
    sql`
      UPDATE ${schema.recordedEdgesTable}
      SET recorded_to = ${recordedRevision}
      WHERE graph_id = ${graphId}
        AND (from_kind = ${nodeKind} OR to_kind = ${nodeKind})
        AND recorded_to = ${RECORDED_MAX_REVISION}
    `,
  );
}

export async function closeRecordedHardDeletedKind(
  target: OperationBackend,
  schema: SqlSchema,
  graphId: string,
  removal: Readonly<{ entity: "node" | "edge"; kind: string }>,
  ownsWriteLock: boolean,
): Promise<void> {
  const recordedCommit = await allocateRecordedCommit(
    target,
    schema,
    graphId,
    ownsWriteLock,
    undefined,
    true,
  );
  if (removal.entity === "node") {
    await closeOpenByKind(
      target,
      schema.recordedNodesTable,
      graphId,
      removal.kind,
      recordedCommit.revision,
    );
    await closeOpenEdgesByNodeKind(
      target,
      schema,
      graphId,
      removal.kind,
      recordedCommit.revision,
    );
    return;
  }
  await closeOpenByKind(
    target,
    schema.recordedEdgesTable,
    graphId,
    removal.kind,
    recordedCommit.revision,
  );
}

/**
 * The ids of the edges a hard delete of the node removes, at either endpoint.
 *
 * Spelled like `edgeAtEitherEndpoint` (`backend/drizzle/operations/shared.ts`),
 * the predicate of the delete this capture mirrors: the graph equality is
 * repeated inside each arm with no conjunct shared by both, so SQLite without
 * planner statistics seeks both endpoint indexes instead of walking the
 * graph's edges. That builder renders Drizzle columns and this one a portable
 * fragment, so the two spellings stay side by side rather than share code;
 * `tests/backends/sqlite/edge-endpoint-delete-plan.test.ts` plans both.
 */
export async function queryConnectedEdgeIds(
  target: OperationBackend,
  schema: SqlSchema,
  params: HardDeleteNodeParams,
): Promise<readonly string[]> {
  const rows = await dispatch<IdRow>(
    target,
    "execute",
    asCompiledSelectSql(sql`
      SELECT id
      FROM ${schema.edgesTable}
      WHERE (graph_id = ${params.graphId} AND from_kind = ${params.kind} AND from_id = ${params.id})
        OR (graph_id = ${params.graphId} AND to_kind = ${params.kind} AND to_id = ${params.id})
    `),
  );
  return rows.map((row) => row.id);
}
