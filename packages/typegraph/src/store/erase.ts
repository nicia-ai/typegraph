/**
 * `Store.erase()`: removes nodes, and everything this graph's tables still hold
 * about them, in one transaction.
 *
 * The transaction is `EraseLock`, `EraseFind` and `EraseNothing` or
 * `EraseCommit` of `specs/HistoryErasure.tla`; the order it takes its locks in
 * is `RecordedErase` of `specs/LockOrder.tla`.
 *
 *  1. The schema fence, then the graph write lock. What the transaction reads
 *     from here on includes every writer that held the lock before it.
 *  2. Live rows go through the hard delete every other caller uses, which locks
 *     all of them and reaches every refusal before its first write.
 *  3. Capture flushes at a revision of its own, even when only history is left
 *     to remove, and so takes the clock lock.
 *  4. What the flush and earlier commits recorded is removed. The revision
 *     journal goes last of all: its triggers add entries for the live deletes.
 *  5. The floor is raised to that revision, and every relation is read again.
 */
import { resolveCatalog } from "../backend/capabilities/catalog";
import {
  MERGE_PROVENANCE_KIND,
  provenanceGraphId,
  WORKING_COPY_LEDGER_TABLE,
} from "../backend/copies-outside-graph";
import { RECORDED_ERASURE_FLOOR_COLUMN } from "../backend/recorded-storage";
import { REVISION_JOURNAL_ENTITY } from "../backend/revision-journal";
import type { GraphDef } from "../core/define-graph";
import {
  createRecordedInstant,
  parseRecordedInstant,
  type RecordedInstant,
} from "../core/temporal";
import {
  ConfigurationError,
  DatabaseOperationError,
  KindNotFoundError,
  UnsupportedBackendCapabilityError,
} from "../errors";
import {
  resolveRevisionChangesTableName,
  type SqlSchema,
  storeOperationsTableName,
} from "../query/compiler/schema";
import { getDialect } from "../query/dialect";
import { sql, type SqlFragment } from "../query/sql-fragment";
import {
  asCompiledReadRowsSql,
  asCompiledWriteRowsSql,
} from "../query/sql-intent";
import { chunk } from "../utils/array";
import { compareCodePoints } from "../utils/compare";
import { requireDefined } from "../utils/presence";
import { nodeRefKey } from "../utils/tuple-key";
import {
  enterTransactionOperation,
  type OperationBackend,
} from "./operation-scope";
import {
  freshSnapshotUnprovableError,
  lockStoreWriteFence,
} from "./operations/write-fence-prelude";
import {
  forceRecordedGraphRevision,
  readRecordedClock,
  readRecordedErasureFloor,
  withTransactionPreCommitHook,
} from "./recorded-capture";
import {
  storeCaptureEnabled,
  transactionHardDeleteNodes,
} from "./runtime-port";
import type { Store } from "./store";
import type { NodeRef } from "./types";

const ERASE_OPERATION = "store.erase()";

/**
 * Node ids one statement names, below the smallest bind limit a backend with
 * interactive transactions has.
 */
const ERASE_NODE_CHUNK = 200;

/** The columns that name an edge's two ends. */
const EDGE_ENDS = [
  { kind: "from_kind", id: "from_id" },
  { kind: "to_kind", id: "to_id" },
] as const;

/**
 * A relation of the graph that {@link ErasureReport.removed} counts, under the
 * name `inspectGraphStorage()` gives it.
 */
export type ErasedRelation =
  | "nodes"
  | "edges"
  | "uniques"
  | "fulltext"
  | "recordedNodes"
  | "recordedEdges"
  | "revisionChanges";

/**
 * A place in the same database that can hold a copy of the graph's data and
 * that `store.erase()` leaves as it is.
 *
 * - `workingCopy`: a durable PostgreSQL working copy of this graph.
 * - `unattributedWorkingCopies`: working copies whose record does not say which
 *   graph they were made from.
 * - `storeOperations`: stored requests and results of durable operations.
 * - `provenanceSidecar`: stored contributions of earlier merges.
 * - `unattributedJournalEntries`: revision journal entries of deleted edges
 *   that have no recorded version, as of a time without history. An
 *   entry holds the edge's kind and id, and nothing says which nodes it joined.
 *
 * The counts are of the whole graph. They do not say that an erased node is in
 * any of them.
 */
export type ErasureNotReached =
  | Readonly<{ place: "workingCopy"; allocationId: string }>
  | Readonly<{
      place:
        | "unattributedWorkingCopies"
        | "storeOperations"
        | "provenanceSidecar"
        | "unattributedJournalEntries";
      count: number;
    }>;

/** What one `store.erase()` did. It names none of the nodes it erased. */
export type ErasureReport = Readonly<{
  graphId: string;
  /**
   * The graph's erasure floor after the call: reads of recorded history before
   * it may be incomplete. `undefined` while nothing was ever erased.
   */
  floor: RecordedInstant | undefined;
  subjects: Readonly<{
    /** Distinct nodes the call named. */
    requested: number;
    /** How many of them the graph still held anything about. */
    found: number;
    /** Composition parts that were deleted, and erased, with a named node. */
    cascadedParts: number;
  }>;
  /** Rows removed, by relation. Versions of one entity count separately. */
  removed: Readonly<Record<ErasedRelation, number>>;
  /** Always zero: a call that leaves a row behind throws and rolls back. */
  remaining: 0;
  /** Places that can hold copies the call did not reach. */
  notReached: readonly ErasureNotReached[];
}>;

type NodeKey = Readonly<{ kind: string; id: string }>;
type NodeGroup = Readonly<{ kind: string; ids: readonly string[] }>;
type IdRow = Readonly<{ id: string }>;

const NOTHING_REMOVED: Readonly<Record<ErasedRelation, number>> = {
  nodes: 0,
  edges: 0,
  uniques: 0,
  fulltext: 0,
  recordedNodes: 0,
  recordedEdges: 0,
  revisionChanges: 0,
};

/** The distinct nodes of `references` by kind, kinds and ids in code-point order. */
function groupByKind(references: readonly NodeKey[]): readonly NodeGroup[] {
  const idsByKind = new Map<string, Set<string>>();
  for (const { kind, id } of references) {
    const ids = idsByKind.get(kind) ?? new Set<string>();
    ids.add(id);
    idsByKind.set(kind, ids);
  }
  return [...idsByKind]
    .toSorted(([left], [right]) => compareCodePoints(left, right))
    .map(([kind, ids]) => ({
      kind,
      ids: [...ids].toSorted((left, right) => compareCodePoints(left, right)),
    }));
}

/** {@link groupByKind} in groups one statement can name. */
function statementGroups(references: readonly NodeKey[]): readonly NodeGroup[] {
  return groupByKind(references).flatMap(({ kind, ids }) =>
    chunk(ids, ERASE_NODE_CHUNK).map((chunkIds) => ({ kind, ids: chunkIds })),
  );
}

/** The sum of what `countGroup` counts for each group of `references`. */
async function sumOver(
  references: readonly NodeKey[],
  countGroup: (group: NodeGroup) => Promise<number>,
): Promise<number> {
  let total = 0;
  for (const group of statementGroups(references))
    total += await countGroup(group);
  return total;
}

/** The statements of one erasure, over one graph's tables. */
function createErasureStatements(
  target: Pick<OperationBackend, "execute" | "dialect" | "capabilities">,
  schema: SqlSchema,
  graphId: string,
) {
  const dialect = getDialect(target.dialect);
  const journal = sql.identifier(
    resolveRevisionChangesTableName(schema.tables),
  );
  const isAmong = (
    kindColumn: string,
    idColumn: string,
    { kind, ids }: NodeGroup,
  ): SqlFragment =>
    sql`(${sql.identifier(kindColumn)} = ${kind} AND ${dialect.inList(sql.identifier(idColumn), ids, false)})`;
  // One statement per end, so that each can use that end's index.
  const atEnds = (group: NodeGroup): readonly SqlFragment[] =>
    EDGE_ENDS.map(({ kind, id }) => isAmong(kind, id, group));
  const isNode = (group: NodeGroup): SqlFragment =>
    isAmong("kind", "id", group);
  const isPacked = (ids: readonly string[]): SqlFragment =>
    dialect.inListParameter(sql`id`, sql`${dialect.packListValue(ids)}`, {
      negated: false,
      elementType: "string",
    });
  // The journal has no index on its keys, so one statement reads it for all.
  const isEntry = (
    references: readonly NodeKey[],
    edgeIds: ReadonlySet<string>,
  ): SqlFragment => {
    const entries = [
      ...groupByKind(references).map(
        ({ kind, ids }) =>
          sql`(entity = ${REVISION_JOURNAL_ENTITY.node} AND kind = ${kind} AND ${isPacked(ids)})`,
      ),
      ...(edgeIds.size === 0 ?
        []
      : [
          sql`(entity = ${REVISION_JOURNAL_ENTITY.edge} AND ${isPacked([...edgeIds])})`,
        ]),
    ];
    return sql`(${sql.join(entries, sql` OR `)})`;
  };

  async function ids(
    relation: SqlFragment,
    column: string,
    where: SqlFragment,
  ): Promise<readonly string[]> {
    const rows = await target.execute<IdRow>(
      asCompiledReadRowsSql(
        sql`SELECT DISTINCT ${sql.identifier(column)} AS id FROM ${relation} WHERE graph_id = ${graphId} AND ${where}`,
      ),
    );
    return rows.map((row) => row.id);
  }

  async function count(
    relation: SqlFragment,
    where: SqlFragment,
    countedGraphId = graphId,
  ): Promise<number> {
    const rows = await target.execute<Readonly<{ row_count: unknown }>>(
      asCompiledReadRowsSql(
        sql`SELECT count(*) AS row_count FROM ${relation} WHERE graph_id = ${countedGraphId} AND ${where}`,
      ),
    );
    return Number(rows[0]?.row_count);
  }

  async function remove(
    relation: SqlFragment,
    where: SqlFragment,
  ): Promise<readonly string[]> {
    const rows = await target.execute<IdRow>(
      asCompiledWriteRowsSql(
        sql`DELETE FROM ${relation} WHERE graph_id = ${graphId} AND ${where} RETURNING id`,
      ),
    );
    return rows.map((row) => row.id);
  }

  return {
    /**
     * The nodes of `references` that the graph holds anything about. The journal has
     * no index on its keys, so it is read only for nodes found nowhere else.
     */
    async findHeld(
      references: readonly NodeKey[],
    ): Promise<readonly NodeKey[]> {
      const held = new Set<string>();
      const sources = [
        [schema.nodesTable, "id", isNode],
        [schema.recordedNodesTable, "id", isNode],
        ...[schema.edgesTable, schema.recordedEdgesTable].flatMap((relation) =>
          EDGE_ENDS.map(
            ({ kind, id }) =>
              [
                relation,
                id,
                (group: NodeGroup) => isAmong(kind, id, group),
              ] as const,
          ),
        ),
        [
          journal,
          "id",
          (group: NodeGroup) =>
            sql`entity = ${REVISION_JOURNAL_ENTITY.node} AND ${isNode(group)}`,
        ],
      ] as const;
      for (const [relation, column, where] of sources) {
        const missing = references.filter((ref) => !held.has(nodeRefKey(ref)));
        for (const group of statementGroups(missing)) {
          for (const id of await ids(relation, column, where(group)))
            held.add(nodeRefKey({ kind: group.kind, id }));
        }
      }
      return references.filter((ref) => held.has(nodeRefKey(ref)));
    },

    async liveNodes(
      references: readonly NodeKey[],
    ): Promise<readonly NodeKey[]> {
      const live: NodeKey[] = [];
      for (const group of statementGroups(references)) {
        for (const id of await ids(schema.nodesTable, "id", isNode(group)))
          live.push({ kind: group.kind, id });
      }
      return live;
    },

    async liveEdgeIds(
      references: readonly NodeKey[],
    ): Promise<ReadonlySet<string>> {
      const edgeIds = new Set<string>();
      for (const group of statementGroups(references)) {
        for (const atEnd of atEnds(group)) {
          for (const id of await ids(schema.edgesTable, "id", atEnd))
            edgeIds.add(id);
        }
      }
      return edgeIds;
    },

    /** Rows the current-state relations hold about `references`. */
    async countLive(
      references: readonly NodeKey[],
    ): Promise<
      Pick<
        Record<ErasedRelation, number>,
        "nodes" | "edges" | "uniques" | "fulltext"
      >
    > {
      const nodes = await this.liveNodes(references);
      const edgeIds = await this.liveEdgeIds(references);
      return {
        nodes: nodes.length,
        edges: edgeIds.size,
        uniques: await sumOver(references, (group) =>
          count(
            sql.identifier(schema.tables.uniques),
            isAmong("concrete_kind", "node_id", group),
          ),
        ),
        // Present exactly when a hard delete writes to it.
        fulltext:
          target.capabilities.fulltext?.supported === true ?
            await sumOver(references, (group) =>
              count(
                sql.identifier(schema.tables.fulltext),
                isAmong("node_kind", "node_id", group),
              ),
            )
          : 0,
      };
    },

    /** Removes the recorded rows and journal entries of `references`. */
    async removeHistory(
      references: readonly NodeKey[],
      removedEdgeIds: ReadonlySet<string>,
    ): Promise<
      Readonly<{
        edgeIds: ReadonlySet<string>;
        removed: Pick<
          Record<ErasedRelation, number>,
          "recordedNodes" | "recordedEdges" | "revisionChanges"
        >;
      }>
    > {
      const groups = statementGroups(references);
      const edgeIds = new Set(removedEdgeIds);
      let recordedNodes = 0;
      let recordedEdges = 0;
      for (const group of groups) {
        const versions = await remove(schema.recordedNodesTable, isNode(group));
        recordedNodes += versions.length;
        // By endpoint: an edge id used again keeps its versions between others.
        for (const atEnd of atEnds(group)) {
          const edges = await remove(schema.recordedEdgesTable, atEnd);
          recordedEdges += edges.length;
          for (const id of edges) edgeIds.add(id);
        }
      }
      const entries = await remove(journal, isEntry(references, edgeIds));
      return {
        edgeIds,
        removed: {
          recordedNodes,
          recordedEdges,
          revisionChanges: entries.length,
        },
      };
    },

    async countHistory(
      references: readonly NodeKey[],
      edgeIds: ReadonlySet<string>,
    ): Promise<number> {
      const rows = await sumOver(references, async (group) => {
        let held = await count(schema.recordedNodesTable, isNode(group));
        for (const atEnd of atEnds(group))
          held += await count(schema.recordedEdgesTable, atEnd);
        return held;
      });
      return rows + (await count(journal, isEntry(references, edgeIds)));
    },

    /**
     * Reads the floor's own column, qualified, so that a database that has not
     * adopted it fails here, before anything is written.
     */
    async assertFloorColumn(): Promise<void> {
      await target.execute(
        asCompiledReadRowsSql(
          sql`SELECT clock.${sql.identifier(RECORDED_ERASURE_FLOOR_COLUMN)} FROM ${schema.recordedClockTable} AS clock WHERE clock.graph_id = ${graphId}`,
        ),
      );
    },

    async raiseFloor(floor: RecordedInstant): Promise<void> {
      await target.execute(
        asCompiledWriteRowsSql(
          sql`UPDATE ${schema.recordedClockTable} SET ${sql.identifier(RECORDED_ERASURE_FLOOR_COLUMN)} = ${floor} WHERE graph_id = ${graphId} RETURNING graph_id`,
        ),
      );
    },

    /** See {@link ErasureNotReached}, `unattributedJournalEntries`. */
    countUnattributedEntries: () => {
      const hasNoRow = (relation: SqlFragment): SqlFragment =>
        sql`NOT EXISTS (SELECT 1 FROM ${relation} AS known WHERE known.graph_id = ${graphId} AND known.id = ${journal}.id)`;
      return count(
        journal,
        sql`entity = ${REVISION_JOURNAL_ENTITY.edge} AND ${hasNoRow(schema.recordedEdgesTable)} AND ${hasNoRow(schema.edgesTable)}`,
      );
    },
    countStoreOperations: () =>
      count(sql.identifier(storeOperationsTableName(schema)), sql`TRUE`),
    countProvenance: () =>
      count(
        schema.nodesTable,
        sql`kind = ${MERGE_PROVENANCE_KIND}`,
        provenanceGraphId(graphId),
      ),
  };
}

/** `place` with its count, when there is something in it. */
function counted(
  place: Exclude<ErasureNotReached["place"], "workingCopy">,
  count: number,
): readonly ErasureNotReached[] {
  return count === 0 ? [] : [{ place, count }];
}

type LedgerRow = Readonly<{ allocation_id: string; origin: unknown }>;

/** The working copies the database's ledger lists, when it has one. */
async function readWorkingCopies(
  target: OperationBackend,
  graphId: string,
): Promise<readonly ErasureNotReached[]> {
  const [ledger] =
    (await resolveCatalog(target)?.tablesExist([WORKING_COPY_LEDGER_TABLE])) ??
    [];
  if (ledger?.exists !== true) return [];
  const rows = await target.execute<LedgerRow>(
    asCompiledReadRowsSql(
      sql`SELECT allocation_id, origin FROM ${sql.identifier(WORKING_COPY_LEDGER_TABLE)} ORDER BY allocation_id`,
    ),
  );
  const graphOf = ({ origin }: LedgerRow): unknown =>
    typeof origin === "object" && origin !== null ?
      Reflect.get(origin, "graphId")
    : undefined;
  const unattributed = rows.filter((row) => graphOf(row) === undefined).length;
  return [
    ...rows
      .filter((row) => graphOf(row) === graphId)
      .map((row) => ({
        place: "workingCopy" as const,
        allocationId: row.allocation_id,
      })),
    ...counted("unattributedWorkingCopies", unattributed),
  ];
}

/**
 * Refuses a store that cannot erase, before any statement. A store that
 * records history has interactive transactions: its construction requires them.
 */
function assertErasable<G extends GraphDef>(store: Store<G>): void {
  const { graphId } = store;
  if (store.recordedTimeOwnership === "engine-native") {
    throw new UnsupportedBackendCapabilityError(
      ERASE_OPERATION,
      "typegraphRecordedTime",
      { graphId, recordedTimeOwnership: store.recordedTimeOwnership },
      "The database engine keeps this graph's history itself. Remove the data with the engine's own tools.",
    );
  }
  if (!storeCaptureEnabled(store)) {
    throw new ConfigurationError(
      "store.erase() requires a store that records history.",
      { code: "ERASURE_REQUIRES_HISTORY", graphId },
      {
        suggestion:
          "Open the graph with { history: true }. Without it, other stores of the graph cannot tell that recorded history was removed.",
      },
    );
  }
  if (store.graph.identity !== undefined) {
    throw new ConfigurationError(
      "store.erase() does not support a graph with identity enabled: identity assertions and the transition log would keep the ids of the erased nodes.",
      { code: "ERASURE_IDENTITY_UNSUPPORTED", graphId },
    );
  }
}

/** What the transaction's callback leaves for the work after the flush. */
type PendingErasure = Readonly<{
  requested: number;
  found: number;
  nodes: readonly NodeKey[];
  cascadedParts: number;
  edgeIds: ReadonlySet<string>;
  live: Pick<
    Record<ErasedRelation, number>,
    "nodes" | "edges" | "uniques" | "fulltext"
  >;
  notReached: readonly ErasureNotReached[];
}>;

/** `Store.erase()`, for the schema version the store writes at. */
export async function eraseNodes<G extends GraphDef>(
  store: Store<G>,
  schemaVersion: number | undefined,
  references: readonly NodeRef[],
): Promise<ErasureReport> {
  assertErasable(store);
  const { graphId, revisionSchema: schema } = store;
  const subjects = groupByKind(references).flatMap(({ kind, ids }) =>
    ids.map((id) => ({ kind, id })),
  );
  let pending: PendingErasure | undefined;
  let report: ErasureReport | undefined;

  const options = withTransactionPreCommitHook(
    store,
    { isolationLevel: "read_committed" },
    async ({ control }) => {
      if (pending === undefined) return;
      const { nodes, live, notReached } = pending;
      const statements = createErasureStatements(control, schema, graphId);
      const history = await statements.removeHistory(nodes, pending.edgeIds);
      const instant = parseRecordedInstant(
        requireDefined(
          await readRecordedClock(control, schema, graphId),
          "An erasure commits at a recorded revision.",
        ),
      );
      if (instant.kind !== "typegraph")
        throw new TypeError("Expected a TypeGraph recorded instant.");
      await statements.raiseFloor(
        createRecordedInstant(instant.revision, instant.recordedAt),
      );
      const left = await statements.countLive(nodes);
      const remaining =
        left.nodes +
        left.edges +
        left.uniques +
        left.fulltext +
        (await statements.countHistory(nodes, history.edgeIds));
      if (remaining > 0) {
        throw new DatabaseOperationError(
          `store.erase() found ${remaining} rows of the erased nodes after removing them, and rolled back.`,
          { operation: "erase", entity: "node" },
        );
      }
      report = {
        graphId,
        floor: await readRecordedErasureFloor(control, schema, graphId),
        subjects: {
          requested: pending.requested,
          found: pending.found,
          cascadedParts: pending.cascadedParts,
        },
        removed: { ...live, ...history.removed },
        remaining: 0,
        notReached: [
          ...notReached,
          ...counted(
            "unattributedJournalEntries",
            await statements.countUnattributedEntries(),
          ),
        ],
      };
    },
  );

  await store.transactionWithReceipt(async (tx) => {
    pending = undefined;
    const operation = enterTransactionOperation(tx);
    const { backend } = operation;
    await lockStoreWriteFence(operation, {
      graphId,
      schemaVersion,
      graphLock: "required",
      requireFreshSnapshot: true,
      freshSnapshotError: (isolation) =>
        freshSnapshotUnprovableError(
          ERASE_OPERATION,
          graphId,
          isolation,
          "evidence",
        ),
      staleSchemaError: (cause) => cause,
    });
    const statements = createErasureStatements(backend, schema, graphId);
    await statements.assertFloorColumn();
    const held = await statements.findHeld(subjects);
    const notReached: readonly ErasureNotReached[] = [
      ...(await readWorkingCopies(backend, graphId)),
      ...counted("storeOperations", await statements.countStoreOperations()),
      ...counted("provenanceSidecar", await statements.countProvenance()),
    ];
    if (held.length === 0) {
      report = {
        graphId,
        floor: await readRecordedErasureFloor(backend, schema, graphId),
        subjects: {
          requested: subjects.length,
          found: 0,
          cascadedParts: 0,
        },
        removed: NOTHING_REMOVED,
        remaining: 0,
        notReached: [
          ...notReached,
          ...counted(
            "unattributedJournalEntries",
            await statements.countUnattributedEntries(),
          ),
        ],
      };
      return;
    }

    const live = await statements.liveNodes(held);
    const unregistered = live.find(
      ({ kind }) => !Object.hasOwn(store.graph.nodes, kind),
    );
    if (unregistered !== undefined) {
      throw new KindNotFoundError(unregistered.kind, "node", {
        graphId,
        suggestion:
          "The graph no longer declares this kind but still holds its rows. Run store.materializeRemovals() first, then erase the recorded history that is left.",
      });
    }
    const heldKeys = new Set(held.map((ref) => nodeRefKey(ref)));
    pending = {
      requested: subjects.length,
      found: held.length,
      nodes: held,
      cascadedParts: 0,
      edgeIds: new Set(),
      live: NOTHING_REMOVED,
      notReached,
    };
    await transactionHardDeleteNodes(tx, groupByKind(live), async (deleted) => {
      const parts = deleted.filter((node) => !heldKeys.has(nodeRefKey(node)));
      const nodes = [...held, ...parts];
      pending = {
        ...requireDefined(pending),
        nodes,
        cascadedParts: parts.length,
        edgeIds: await statements.liveEdgeIds(nodes),
        live: await statements.countLive(nodes),
      };
    });
    forceRecordedGraphRevision(operation, graphId);
  }, options);

  return requireDefined(report, "A committed erasure has a report.");
}
