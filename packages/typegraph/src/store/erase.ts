/**
 * `Store.erase()`: removes nodes, and everything this graph's tables still hold
 * about them, in one transaction.
 *
 * The transaction is `EraseLock`, `EraseFind` and `EraseNothing` or
 * `EraseCommit` of `specs/HistoryErasure.tla`; the order it takes its locks in
 * is `RecordedErase` of `specs/LockOrder.tla`.
 *
 *  1. The schema fence, the graph write lock, then a graph's identity lock.
 *     What the transaction reads from here on includes every writer that held
 *     them before it.
 *  2. Live rows go through the hard delete every other caller uses, which locks
 *     all of them and reaches every refusal before its first write. It also
 *     detaches the nodes from their identity classes.
 *  3. Capture flushes at a revision of its own, even when only history is left
 *     to remove, and so takes the clock lock.
 *  4. What the flush and earlier commits recorded is removed. The revision
 *     journal goes last of all: its triggers add entries for the live deletes.
 *  5. The floor is raised to that revision, and every relation is read again.
 */
import { resolveCatalog } from "../backend/capabilities/catalog";
import {
  MERGE_PROVENANCE_KIND,
  type MergeProvenanceProps,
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
  createIdentityErasure,
  type PresentIdentityRelations,
  presentIdentityRelations,
} from "../identity/erasure";
import { detachIdentityForNode } from "../identity/service-maintenance";
import { lockIdentityGraph } from "../identity/service-read";
import {
  resolveRevisionChangesTableName,
  type SqlSchema,
  storeOperationsTableName,
} from "../query/compiler/schema";
import { getDialect } from "../query/dialect";
import { jsonPointer } from "../query/json-pointer";
import { sql, type SqlFragment } from "../query/sql-fragment";
import {
  asCompiledReadRowsSql,
  asCompiledWriteRowsSql,
} from "../query/sql-intent";
import { requireDefined } from "../utils/presence";
import { nodeRefKey } from "../utils/tuple-key";
import {
  createEraseStatements,
  groupByKind,
  type NodeGroup,
  type NodeKey,
  statementGroups,
} from "./erase-statements";
import {
  enterTransactionOperation,
  type Operation,
  type OperationBackend,
} from "./operation-scope";
import { readIdentityParticipants } from "./operations/identity-participation";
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
  | "revisionChanges"
  | "identityAssertions"
  | "identityClosure"
  | "identitySeparation"
  | "recordedIdentityAssertions"
  | "identityTransitions";

/**
 * A place in the same database that can hold a copy of the graph's data and
 * that `store.erase()` leaves as it is.
 *
 * - `workingCopy`: a durable PostgreSQL working copy of this graph.
 * - `unattributedWorkingCopies`: working copies whose record does not say which
 *   graph they were made from.
 * - `storeOperations`: stored requests and results of durable operations.
 * - `provenanceSidecar`: stored contributions of earlier merges. `naming` is how
 *   many of them name a node the call was given or deleted, or an edge it
 *   removed, as the canonical entity or as a branch's source. A source id has no
 *   kind, so one that only looks like an erased node's counts too. Edges a
 *   previous call removed are not known, and not counted.
 * - `unattributedJournalEntries`: revision journal entries of deleted edges
 *   that have no recorded version, as of a time without history. An
 *   entry holds the edge's kind and id, and nothing says which nodes it joined.
 *
 * Every `count` is of the whole graph. It does not say that an erased node is
 * in any of them.
 */
export type ErasureNotReached =
  | Readonly<{ place: "workingCopy"; allocationId: string }>
  | Readonly<{
      place:
        | "unattributedWorkingCopies"
        | "storeOperations"
        | "unattributedJournalEntries";
      count: number;
    }>
  | Readonly<{ place: "provenanceSidecar"; count: number; naming: number }>;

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
  /**
   * Rows removed, by relation. Versions of one entity count separately. The
   * derived identity rows are those that named an erased node: the classes of
   * the nodes that stay are derived again.
   */
  removed: Readonly<Record<ErasedRelation, number>>;
  /** Always zero: a call that leaves a row behind throws and rolls back. */
  remaining: 0;
  /** Places that can hold copies the call did not reach. */
  notReached: readonly ErasureNotReached[];
}>;

const NOTHING_REMOVED: Readonly<Record<ErasedRelation, number>> = {
  nodes: 0,
  edges: 0,
  uniques: 0,
  fulltext: 0,
  recordedNodes: 0,
  recordedEdges: 0,
  revisionChanges: 0,
  identityAssertions: 0,
  identityClosure: 0,
  identitySeparation: 0,
  recordedIdentityAssertions: 0,
  identityTransitions: 0,
};

/** The relations of {@link ErasedRelation} that hold current state. */
type LiveRelation =
  | "nodes"
  | "edges"
  | "uniques"
  | "fulltext"
  | "identityAssertions"
  | "identityClosure"
  | "identitySeparation";

/** Rows of the erased nodes in the current-state relations, and the ids their history is found by. */
type LiveHoldings = Readonly<{
  edgeIds: ReadonlySet<string>;
  assertionIds: ReadonlySet<string>;
  rows: Readonly<Record<LiveRelation, number>>;
}>;

/** What {@link LiveHoldings} and the removed history leave to look for again. */
type HistoryIds = Pick<LiveHoldings, "edgeIds" | "assertionIds">;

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
  target: OperationBackend,
  schema: SqlSchema,
  graphId: string,
  identityRelations: PresentIdentityRelations,
) {
  const identity = createIdentityErasure(
    target,
    schema,
    graphId,
    identityRelations,
  );
  const { count, ids, isAmong, isPacked, remove } = createEraseStatements(
    target,
    graphId,
  );
  const dialect = getDialect(target.dialect);
  const journal = sql.identifier(
    resolveRevisionChangesTableName(schema.tables),
  );
  // One statement per end, so that each can use that end's index.
  const atEnds = (group: NodeGroup): readonly SqlFragment[] =>
    EDGE_ENDS.map((end) => isAmong(end, group));
  const isNode = (group: NodeGroup): SqlFragment =>
    isAmong({ kind: "kind", id: "id" }, group);
  // The journal has no index on its keys, so one statement reads it for all.
  const isEntry = (
    references: readonly NodeKey[],
    edgeIds: ReadonlySet<string>,
  ): SqlFragment => {
    const entries = [
      ...groupByKind(references).map(
        ({ kind, ids }) =>
          sql`(entity = ${REVISION_JOURNAL_ENTITY.node} AND kind = ${kind} AND ${isPacked(sql`id`, ids)})`,
      ),
      ...(edgeIds.size === 0 ?
        []
      : [
          sql`(entity = ${REVISION_JOURNAL_ENTITY.edge} AND ${isPacked(sql`id`, [...edgeIds])})`,
        ]),
    ];
    return sql`(${sql.join(entries, sql` OR `)})`;
  };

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
            (end) =>
              [
                relation,
                end.id,
                (group: NodeGroup) => isAmong(end, group),
              ] as const,
          ),
        ),
      ] as const;
      const inJournal = (group: NodeGroup) =>
        ids(
          journal,
          "id",
          sql`entity = ${REVISION_JOURNAL_ENTITY.node} AND ${isNode(group)}`,
        );
      const probes: readonly ((
        group: NodeGroup,
      ) => Promise<Iterable<string>>)[] = [
        ...sources.map(
          ([relation, column, where]) =>
            (group: NodeGroup) =>
              ids(relation, column, where(group)),
        ),
        (group) => identity.heldIds(group),
        (group) => inJournal(group),
      ];
      for (const probe of probes) {
        const missing = references.filter((ref) => !held.has(nodeRefKey(ref)));
        for (const group of statementGroups(missing)) {
          for (const id of await probe(group))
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

    /** What the current-state relations hold about `references`. */
    async readLive(references: readonly NodeKey[]): Promise<LiveHoldings> {
      const nodes = await this.liveNodes(references);
      const edgeIds = await this.liveEdgeIds(references);
      const identityRows = await identity.liveRows(references);
      return {
        edgeIds,
        assertionIds: identityRows.assertionIds,
        rows: {
          nodes: nodes.length,
          edges: edgeIds.size,
          uniques: await sumOver(references, (group) =>
            count(
              sql.identifier(schema.tables.uniques),
              isAmong({ kind: "concrete_kind", id: "node_id" }, group),
            ),
          ),
          // Present exactly when a hard delete writes to it.
          fulltext:
            target.capabilities.fulltext?.supported === true ?
              await sumOver(references, (group) =>
                count(
                  sql.identifier(schema.tables.fulltext),
                  isAmong({ kind: "node_kind", id: "node_id" }, group),
                ),
              )
            : 0,
          identityAssertions: identityRows.assertionIds.size,
          identityClosure: identityRows.closureRows,
          identitySeparation: identityRows.separationRows,
        },
      };
    },

    removeDormantIdentity: (references: readonly NodeKey[]) =>
      identity.removeDormant(references),

    /** Removes the recorded rows and log entries of `references`. */
    async removeHistory(
      references: readonly NodeKey[],
      live: HistoryIds,
    ): Promise<
      Readonly<{
        ids: HistoryIds;
        removed: Omit<Record<ErasedRelation, number>, LiveRelation>;
      }>
    > {
      const groups = statementGroups(references);
      const edgeIds = new Set(live.edgeIds);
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
      const identityHistory = await identity.removeHistory(
        references,
        live.assertionIds,
      );
      const entries = await remove(journal, isEntry(references, edgeIds));
      return {
        ids: { edgeIds, assertionIds: identityHistory.assertionIds },
        removed: {
          recordedNodes,
          recordedEdges,
          revisionChanges: entries.length,
          recordedIdentityAssertions:
            identityHistory.recordedIdentityAssertions,
          identityTransitions: identityHistory.identityTransitions,
        },
      };
    },

    async countHistory(
      references: readonly NodeKey[],
      { edgeIds, assertionIds }: HistoryIds,
    ): Promise<number> {
      const rows = await sumOver(references, async (group) => {
        let held = await count(schema.recordedNodesTable, isNode(group));
        for (const atEnd of atEnds(group))
          held += await count(schema.recordedEdgesTable, atEnd);
        return held;
      });
      return (
        rows +
        (await identity.countHistory(references, assertionIds)) +
        (await count(journal, isEntry(references, edgeIds)))
      );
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

    /** See {@link ErasureNotReached}, `provenanceSidecar`. */
    async readProvenance(
      references: readonly NodeKey[],
      edgeIds: ReadonlySet<string>,
    ): Promise<readonly ErasureNotReached[]> {
      const countContributions = (where: SqlFragment): Promise<number> =>
        count(
          schema.nodesTable,
          sql`kind = ${MERGE_PROVENANCE_KIND} AND ${where}`,
          provenanceGraphId(graphId),
        );
      const contributions = await countContributions(sql`TRUE`);
      if (contributions === 0) return [];
      const field = (name: keyof MergeProvenanceProps): SqlFragment =>
        dialect.jsonExtractText(sql`props`, jsonPointer([name]));
      const names = (
        role: MergeProvenanceProps["role"],
        matches: readonly SqlFragment[],
      ): SqlFragment =>
        sql`(${field("role")} = ${role} AND (${sql.join(matches, sql` OR `)}))`;
      const named = [
        ...(references.length === 0 ?
          []
        : [
            names("node", [
              ...groupByKind(references).map(
                ({ kind, ids }) =>
                  sql`(${field("canonicalKind")} = ${kind} AND ${isPacked(field("canonicalId"), ids)})`,
              ),
              isPacked(
                field("sourceId"),
                references.map(({ id }) => id),
              ),
            ]),
          ]),
        ...(edgeIds.size === 0 ?
          []
        : [
            names("edge", [
              isPacked(field("canonicalId"), [...edgeIds]),
              isPacked(field("sourceId"), [...edgeIds]),
            ]),
          ]),
      ];
      return [
        {
          place: "provenanceSidecar",
          count: contributions,
          naming:
            named.length === 0 ?
              0
            : await countContributions(sql`(${sql.join(named, sql` OR `)})`),
        },
      ];
    },
  };
}

/** `place` with its count, when there is something in it. */
function counted(
  place: Exclude<
    ErasureNotReached["place"],
    "workingCopy" | "provenanceSidecar"
  >,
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
}

/**
 * Detaches what the hard delete did not: a node that was deleted while the
 * graph's identity was disabled can still be in an assertion or a class.
 */
async function detachLeftParticipants(
  ctx: Parameters<typeof detachIdentityForNode>[0],
  operation: Operation,
  nodes: readonly NodeKey[],
): Promise<void> {
  const { backend } = operation;
  for (const { kind, ids } of groupByKind(nodes)) {
    const left = await readIdentityParticipants(ctx, backend, kind, ids);
    for (const id of left)
      await detachIdentityForNode(
        ctx,
        operation,
        backend,
        { kind, id },
        "hard",
      );
  }
}

/** What the transaction's callback leaves for the work after the flush. */
type PendingErasure = Readonly<{
  requested: number;
  found: number;
  nodes: readonly NodeKey[];
  /** `nodes`, and the nodes the call named that the graph does not hold. */
  named: readonly NodeKey[];
  cascadedParts: number;
  live: LiveHoldings;
  identityRelations: PresentIdentityRelations;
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
      const { nodes, live, identityRelations, notReached } = pending;
      const statements = createErasureStatements(
        control,
        schema,
        graphId,
        identityRelations,
      );
      const history = await statements.removeHistory(nodes, live);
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
      const left = await statements.readLive(nodes);
      const remaining =
        Object.values(left.rows).reduce((total, rows) => total + rows, 0) +
        (await statements.countHistory(nodes, history.ids));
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
        removed: { ...live.rows, ...history.removed },
        remaining: 0,
        notReached: [
          ...notReached,
          ...(await statements.readProvenance(
            pending.named,
            history.ids.edgeIds,
          )),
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
    const { identity } = store.graph;
    if (identity !== undefined) await lockIdentityGraph(backend, graphId);
    const identityRelations = await presentIdentityRelations(backend, schema);
    const statements = createErasureStatements(
      backend,
      schema,
      graphId,
      identityRelations,
    );
    await statements.assertFloorColumn();
    const held = await statements.findHeld(subjects);
    const notReached: readonly ErasureNotReached[] = [
      ...(await readWorkingCopies(backend, graphId)),
      ...counted("storeOperations", await statements.countStoreOperations()),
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
          ...(await statements.readProvenance(subjects, new Set())),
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
    const describe = async (parts: readonly NodeKey[]): Promise<void> => {
      const nodes = [...held, ...parts];
      pending = {
        requested: subjects.length,
        found: held.length,
        nodes,
        named: [...subjects, ...parts],
        cascadedParts: parts.length,
        live: await statements.readLive(nodes),
        identityRelations,
        notReached,
      };
    };
    // The delete describes what it takes once it knows the composition parts.
    if (live.length === 0) await describe([]);
    await transactionHardDeleteNodes(tx, groupByKind(live), (deleted) =>
      describe(deleted.filter((node) => !heldKeys.has(nodeRefKey(node)))),
    );
    const { nodes } = requireDefined(
      pending as PendingErasure | undefined,
      "An erasure describes its nodes before it deletes them.",
    );
    await (identity === undefined ?
      statements.removeDormantIdentity(nodes)
    : detachLeftParticipants(
        { graphId, sameIdAcrossKinds: identity.sameIdAcrossKinds, schema },
        operation,
        nodes,
      ));
    forceRecordedGraphRevision(operation, graphId);
  }, options);

  return requireDefined(report, "A committed erasure has a report.");
}
