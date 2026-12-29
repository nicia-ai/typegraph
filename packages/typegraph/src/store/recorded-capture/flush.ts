import { type BATCH_POINT_READ } from "../../backend/capabilities/bundle-registry";
import { type BundleVerdictOf } from "../../backend/capabilities/resolve";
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
  asCompiledReadRowsSql,
  asCompiledWriteRowsSql,
} from "../../query/sql-intent";
import { chunk } from "../../utils/array";
import { isPresent } from "../../utils/presence";
import { getEdgeRowsByIds } from "../edge-fetch";
import { getNodeRowsByIds } from "../node-fetch";
import type { OperationBackend } from "../operation-scope";
import {
  type AllocatedRecordedCommit,
  allocateRecordedCommit,
  commitRecordedGraph,
  commitsRecordedRowsWithClock,
} from "./clock";
import {
  closeIntervalsStatement,
  type CommitEntry,
  NO_COMMIT_ENTRIES,
  openIntervalsStatement,
} from "./commit-statements";
import { executeStatement } from "./guards";
import {
  RECORDED_EDGES,
  RECORDED_IDENTITY_ASSERTIONS,
  RECORDED_NODES,
  recordedEdgeChunkSize,
  recordedIdentityAssertionChunkSize,
  recordedIdentityTransitionChunkSize,
  recordedImage,
  type RecordedInsert,
  recordedNodeChunkSize,
  type RecordedOperation,
  type RecordedRelation,
} from "./relations";

type TouchedNode = Readonly<{
  entity: "node";
  graphId: string;
  kind: string;
  id: string;
  // The after-image returned by the live write, when it returned one. Carried so
  // flush can build the recorded row without re-reading a row the write already
  // handed back. Absent for writes that return no row.
  afterImage?: NodeRow | undefined;
}>;

type TouchedEdge = Readonly<{
  entity: "edge";
  graphId: string;
  id: string;
  afterImage?: EdgeRow | undefined;
  /**
   * The kind of each hard delete that may have removed this id in the
   * transaction, `undefined` for one that did not know it.
   */
  removedUnder: readonly (string | undefined)[];
}>;

type TouchedIdentityAssertion = Readonly<{
  entity: "identity";
  graphId: string;
  id: string;
  afterImage?: IdentityAssertionStorageRow | undefined;
}>;

export type TouchedEntity =
  TouchedNode | TouchedEdge | TouchedIdentityAssertion;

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
 * `entity` as the transaction's latest touch of it, keeping what only an
 * earlier touch knew: the kinds an edge was removed under.
 */
export function withEarlierTouch(
  entity: TouchedEntity,
  earlier: TouchedEntity | undefined,
): TouchedEntity {
  if (entity.entity !== "edge" || earlier?.entity !== "edge") return entity;
  if (earlier.removedUnder.length === 0) return entity;
  return {
    ...entity,
    removedUnder: [...earlier.removedUnder, ...entity.removedUnder],
  };
}

/**
 * The kind an edge's open interval is recorded under, or `undefined` when the
 * transaction leaves that uncertain. The relation is indexed by kind and id,
 * so a close that names no kind can read every open interval of the graph.
 *
 * `edge` carries its after-image if it has one. An edge id changes kind only
 * when its row is removed, so the interval's kind is that of the row left
 * behind unless a removal disagrees.
 */
function openIntervalKind(edge: TouchedEdge): string | undefined {
  const { afterImage, removedUnder } = edge;
  const kinds = new Set(removedUnder);
  if (afterImage !== undefined) kinds.add(afterImage.kind);
  return kinds.size === 1 ? [...kinds][0] : undefined;
}

/**
 * Closes every open recorded interval for the given ids in one statement and
 * returns, per id, whether the row it just closed was a soft-delete tombstone.
 */
async function closeOpenReturning(
  target: OperationBackend,
  schema: SqlSchema,
  relation: Pick<RecordedRelation<never>, "name" | "table">,
  graphId: string,
  ids: readonly string[],
  recordedRevision: number,
  kind?: string,
): Promise<ReadonlyMap<string, boolean>> {
  const rows = await target.execute<ClosedRow>(
    asCompiledWriteRowsSql(
      closeIntervalsStatement(schema, relation, {
        graphId,
        kind,
        ids,
        revision: recordedRevision,
      }),
    ),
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

/** The ids of `edges` by the kind their open intervals are recorded under. */
function edgeIdsByIntervalKind(
  edges: readonly TouchedEdge[],
): ReadonlyMap<string | undefined, readonly string[]> {
  const byKind = new Map<string | undefined, string[]>();
  for (const edge of edges) {
    const kind = openIntervalKind(edge);
    const ids = byKind.get(kind) ?? [];
    ids.push(edge.id);
    byKind.set(kind, ids);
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
    ...recordedImage(row),
    operation: recordedOp(closed.has(row.id), closed.get(row.id) ?? false, row),
  }));
}

async function openIntervals<Row>(
  target: OperationBackend,
  schema: SqlSchema,
  relation: RecordedRelation<Row>,
  opened: readonly RecordedInsert<Row>[],
  recordedRevision: number,
): Promise<void> {
  if (opened.length === 0) return;
  await executeStatement(
    target,
    openIntervalsStatement(schema, relation, opened, recordedRevision),
  );
}

async function flushNodes(
  target: OperationBackend,
  batchPointRead: BundleVerdictOf<typeof BATCH_POINT_READ>,
  schema: SqlSchema,
  graphId: string,
  entities: readonly TouchedNode[],
  recordedRevision: number,
): Promise<void> {
  const chunkSize = recordedNodeChunkSize(target);
  for (const [kind, group] of groupNodesByKind(entities)) {
    for (const entityChunk of chunk(group, chunkSize)) {
      const ids = entityChunk.map((entity) => entity.id);
      const closed = await closeOpenReturning(
        target,
        schema,
        RECORDED_NODES,
        graphId,
        ids,
        recordedRevision,
        kind,
      );
      const afterById = await resolveAfterImages(entityChunk, (missing) =>
        getNodeRowsByIds(target, batchPointRead, graphId, kind, missing),
      );
      await openIntervals(
        target,
        schema,
        RECORDED_NODES,
        recordedInsertsFor(afterById, closed),
        recordedRevision,
      );
    }
  }
}

async function flushEdges(
  target: OperationBackend,
  batchPointRead: BundleVerdictOf<typeof BATCH_POINT_READ>,
  schema: SqlSchema,
  graphId: string,
  entities: readonly TouchedEdge[],
  recordedRevision: number,
): Promise<void> {
  const chunkSize = recordedEdgeChunkSize(target);
  for (const entityChunk of chunk(entities, chunkSize)) {
    const edges = await withAfterImages(entityChunk, (missing) =>
      getEdgeRowsByIds(target, batchPointRead, graphId, missing),
    );
    const closed = new Map<string, boolean>();
    for (const [kind, ids] of edgeIdsByIntervalKind(edges)) {
      const closedOfKind = await closeOpenReturning(
        target,
        schema,
        RECORDED_EDGES,
        graphId,
        ids,
        recordedRevision,
        kind,
      );
      for (const [id, wasTombstone] of closedOfKind) {
        closed.set(id, wasTombstone);
      }
    }
    const afterById = new Map(
      edges.flatMap(({ id, afterImage }) =>
        afterImage === undefined ? [] : [[id, afterImage] as const],
      ),
    );
    await openIntervals(
      target,
      schema,
      RECORDED_EDGES,
      recordedInsertsFor(afterById, closed),
      recordedRevision,
    );
  }
}

async function getIdentityAssertionRowsByIds(
  target: OperationBackend,
  schema: SqlSchema,
  graphId: string,
  ids: readonly string[],
): Promise<ReadonlyMap<string, IdentityAssertionStorageRow>> {
  if (ids.length === 0) return new Map();
  const rows = await target.execute<IdentityAssertionStorageRow>(
    asCompiledReadRowsSql(sql`
      SELECT ${IDENTITY_ASSERTION_COLUMNS}
      FROM ${schema.identityAssertionsTable}
      WHERE graph_id = ${graphId}
        AND id IN (${sqlValueList(ids)})
    `),
  );
  return new Map(rows.map((row) => [row.id, row] as const));
}

async function flushIdentityAssertions(
  target: OperationBackend,
  schema: SqlSchema,
  graphId: string,
  entities: readonly TouchedIdentityAssertion[],
  recordedRevision: number,
): Promise<void> {
  if (entities.length === 0) return;
  const chunkSize = recordedIdentityAssertionChunkSize(target);
  for (const entityChunk of chunk(entities, chunkSize)) {
    const ids = entityChunk.map((entity) => entity.id);
    const closed = await closeOpenReturning(
      target,
      schema,
      RECORDED_IDENTITY_ASSERTIONS,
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
    await openIntervals(
      target,
      schema,
      RECORDED_IDENTITY_ASSERTIONS,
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
async function flushIdentityTransitions(
  target: OperationBackend,
  schema: SqlSchema,
  graphId: string,
  notes: readonly IdentityTransitionNote[],
  revision: number,
  recordedAt: string,
): Promise<void> {
  if (notes.length === 0) return;
  const chunkSize = recordedIdentityTransitionChunkSize(target);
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

/**
 * The most entities one commit statement carries. The engine's cost to plan
 * the statement grows faster than its rows, while the chunked statements it
 * replaces cost the same round trips whatever the count. Measured on PostgreSQL
 * 18 over loopback, where a round trip is cheapest, committing updates of one
 * node kind: the single statement wins at 4 entities, ties at 8, and takes
 * 1.2 times as long at 16 and 1.5 times at 32.
 */
const FUSED_COMMIT_ENTITIES_MAX = 8;

/** One graph's captured writes, as a capture scope hands them to the flush. */
export type RecordedGraphFlush = Readonly<{
  graphId: string;
  entities: readonly TouchedEntity[];
  identityTransitions: readonly IdentityTransitionNote[];
  /** See {@link holdsRecordedGraphWriteLock}. */
  holdsGraphWriteLock: boolean;
  /** Whether the transaction already owns SQLite's writer slot. */
  ownsWriteLock: boolean;
}>;

type TouchedByRelation = Readonly<{
  nodes: readonly TouchedNode[];
  edges: readonly TouchedEdge[];
  identity: readonly TouchedIdentityAssertion[];
}>;

function commitEntry<Row>(
  entity: Readonly<{
    id: string;
    kind?: string | undefined;
    afterImage?: Row | undefined;
  }>,
): CommitEntry<Row> {
  const { id, kind, afterImage } = entity;
  if (afterImage !== undefined) return { image: recordedImage(afterImage) };
  return {
    image: undefined,
    key: { id, ...(kind === undefined ? {} : { kind }) },
  };
}

/** Attaches the after-image to every entity whose live write returned none. */
async function withAfterImages<
  Entity extends Readonly<{ id: string; afterImage?: unknown }>,
>(
  entities: readonly Entity[],
  readMissing: (
    ids: readonly string[],
  ) => Promise<ReadonlyMap<string, NonNullable<Entity["afterImage"]>>>,
): Promise<readonly Entity[]> {
  const missing = entities.filter((entity) => entity.afterImage === undefined);
  if (missing.length === 0) return entities;
  const rows = await readMissing(missing.map((entity) => entity.id));
  return entities.map((entity) => {
    const afterImage = entity.afterImage ?? rows.get(entity.id);
    return afterImage === undefined ? entity : { ...entity, afterImage };
  });
}

async function resolveTouched(
  target: OperationBackend,
  batchPointRead: BundleVerdictOf<typeof BATCH_POINT_READ>,
  schema: SqlSchema,
  graphId: string,
  touched: TouchedByRelation,
): Promise<TouchedByRelation> {
  const nodes: TouchedNode[] = [];
  for (const [kind, group] of groupNodesByKind(touched.nodes)) {
    nodes.push(
      ...(await withAfterImages(group, (missing) =>
        getNodeRowsByIds(target, batchPointRead, graphId, kind, missing),
      )),
    );
  }
  return {
    nodes,
    edges: await withAfterImages(touched.edges, (missing) =>
      getEdgeRowsByIds(target, batchPointRead, graphId, missing),
    ),
    identity: await withAfterImages(touched.identity, (missing) =>
      getIdentityAssertionRowsByIds(target, schema, graphId, missing),
    ),
  };
}

/**
 * Writes one graph's recorded commit: one revision for everything the
 * transaction changed in it, and the history rows stamped with it.
 *
 * On an engine that can fuse the steps a small commit is one statement. When
 * that statement does not apply it has written nothing, and the whole
 * portable sequence runs in its place.
 */
export async function flushRecordedGraph(
  target: OperationBackend,
  batchPointRead: BundleVerdictOf<typeof BATCH_POINT_READ>,
  schema: SqlSchema,
  flush: RecordedGraphFlush,
): Promise<AllocatedRecordedCommit> {
  const { graphId, entities, holdsGraphWriteLock } = flush;
  let touched: TouchedByRelation = {
    nodes: entities.filter((entity) => entity.entity === "node"),
    edges: entities.filter((entity) => entity.entity === "edge"),
    identity: entities.filter((entity) => entity.entity === "identity"),
  };
  const fusesRows =
    commitsRecordedRowsWithClock(target) &&
    entities.length <= FUSED_COMMIT_ENTITIES_MAX;
  if (fusesRows) {
    touched = await resolveTouched(
      target,
      batchPointRead,
      schema,
      graphId,
      touched,
    );
  }
  const { commit, wroteEntries } = await commitRecordedGraph(
    target,
    schema,
    graphId,
    {
      entries:
        fusesRows ?
          {
            nodes: touched.nodes.map((node) => commitEntry(node)),
            edges: touched.edges.map((edge) =>
              commitEntry({ ...edge, kind: openIntervalKind(edge) }),
            ),
            edgeKindsCertain: touched.edges.every(
              (edge) => openIntervalKind(edge) !== undefined,
            ),
            identity: touched.identity.map((assertion) =>
              commitEntry(assertion),
            ),
          }
        : NO_COMMIT_ENTRIES,
      holdsGraphWriteLock,
      ownsWriteLock: flush.ownsWriteLock,
    },
  );
  if (!wroteEntries) {
    const { revision } = commit;
    await flushNodes(
      target,
      batchPointRead,
      schema,
      graphId,
      touched.nodes,
      revision,
    );
    await flushEdges(
      target,
      batchPointRead,
      schema,
      graphId,
      touched.edges,
      revision,
    );
    await flushIdentityAssertions(
      target,
      schema,
      graphId,
      touched.identity,
      revision,
    );
  }
  await flushIdentityTransitions(
    target,
    schema,
    graphId,
    flush.identityTransitions,
    commit.revision,
    commit.recordedAt,
  );
  return commit;
}

async function closeOpenByKind(
  target: OperationBackend,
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
  target: OperationBackend,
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
export async function queryConnectedEdges(
  target: OperationBackend,
  schema: SqlSchema,
  params: HardDeleteNodeParams,
): Promise<readonly Pick<EdgeRow, "id" | "kind">[]> {
  return target.execute<Pick<EdgeRow, "id" | "kind">>(
    asCompiledReadRowsSql(sql`
      SELECT id, kind
      FROM ${schema.edgesTable}
      WHERE (graph_id = ${params.graphId} AND from_kind = ${params.kind} AND from_id = ${params.id})
        OR (graph_id = ${params.graphId} AND to_kind = ${params.kind} AND to_id = ${params.id})
    `),
  );
}
