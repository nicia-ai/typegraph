import { getTableName, type SQL, sql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { SQLiteSyncDialect } from "drizzle-orm/sqlite-core";

import type { FulltextStrategy } from "../../../query/dialect/fulltext-strategy";
import type { VectorStrategy } from "../../../query/dialect/vector-strategy";
import { isSqlFragment, type SqlFragment } from "../../../query/sql-fragment";
import { type EdgeCardinalityAxisRef } from "../../../store/claims/edge-claims";
import { isPresent, requireDefined } from "../../../utils/presence";
import type { PrimaryKeyRelation } from "../../../utils/sql-errors";
import type {
  AtomicEdgeDeleteBatchInput,
  AtomicEdgeResolvedUpdateEntry,
  AtomicNodeBatchEntry,
  AtomicNodeBatchResultMode,
  AtomicNodeDeleteBatchInput,
  AtomicNodePostimageEntry,
  AtomicNodeProjectionFamily,
  AtomicNodeReplacementEntry,
  AtomicNodeResolvedUpdateEntry,
} from "../../capabilities/atomic-mutation-program";
import type { FenceSql } from "../../capabilities/write-fence";
import { nowIso } from "../../row-mappers";
import type {
  CheckUniqueBatchParams,
  CheckUniqueParams,
  ClaimEdgeCardinalityParams,
  CompareAndSetNodeParams,
  CompositionClaimScope,
  ContributionMaterializationIdentity,
  CountEdgesAtEndpointParams,
  CountEdgesByKindParams,
  CountNodesByKindParams,
  DeleteEdgeParams,
  DeleteEdgesBatchParams,
  DeleteFulltextBatchParams,
  DeleteFulltextParams,
  DeleteNodeParams,
  DeleteUniqueParams,
  EdgeExistsBetweenParams,
  FindEdgesByEndpointSetParams,
  FindEdgesByHeterogeneousEndpointSetParams,
  FindEdgesByKindParams,
  FindEdgesConnectedToNodesParams,
  FindEdgesConnectedToParams,
  FindNodesByKindParams,
  FindRowsAcrossKindsParams,
  FindUniqueHoldersParams,
  FulltextSearchParams,
  HardDeleteEdgeParams,
  HardDeleteNodeParams,
  HardDeleteNodesBatchParams,
  HardDeleteUniquesByConcreteKindParams,
  HardDeleteUniquesByNodeIdsParams,
  HybridSearchParams,
  InsertEdgeParams,
  InsertNodeParams,
  InsertSchemaParams,
  InsertUniqueParams,
  ManagedNodeCreatePlan,
  OwnerClaimKeysParams,
  PurgeEdgeClaimsParams,
  RecordContributionMaterializationParams,
  ReleaseUniquesByOwnerParams,
  ResolvedNodeUpdateBatchParams,
  SchemaGraphWriteFenceParams,
  SchemaWriteFenceParams,
  SqlDialect,
  UpdateEdgeParams,
  UpdateEdgePropsBatchParams,
  UpdateNodeParams,
  UpdateNodeSetParams,
  UpsertFulltextBatchParams,
  UpsertFulltextParams,
} from "../../types";
import { toDrizzleSql } from "../execution/types";
import { buildLockSchemaVersionAndGraphWrite } from "../postgres-schema-write-fence";
import type { PostgresTables } from "../schema/postgres";
import type { SqliteTables } from "../schema/sqlite";
import {
  type AtomicNodeClaimEntry,
  atomicNodeOwnerRowLockGroups,
  buildAtomicDeletedNodeClaimReleaseWithSchemaFence,
  buildAtomicNodeClaimCleanupWithSchemaFence,
  buildAtomicNodeClaimGatePredicateWithSchemaFence,
  buildAtomicNodeClaimUpsertWithSchemaFence,
  buildAtomicNodeReplacementClaimReleaseWithSchemaFence,
} from "./atomic-node-claims";
import type { StatementCompiler } from "./bound-statement";
import { buildClearGraph, type ClearGraphStatement } from "./clear";
import {
  buildCountEdgesByKind,
  buildCountNodesByKind,
  buildFindActiveEdgesBySourceV1,
  buildFindEdgesAcrossKinds,
  buildFindEdgesByEndpointSet,
  buildFindEdgesByHeterogeneousEndpointSet,
  buildFindEdgesByKind,
  buildFindEdgesByMatchIdentity,
  buildFindNodesAcrossKinds,
  buildFindNodesByKind,
} from "./collections";
import {
  buildContendedCompositionEdgeRowAudit,
  buildContendedEdgeRowAudit,
  buildContendedUniqueRowAudit,
  buildDisjointOverlapAudit,
  buildMisassignedEdgeEndpointAudit,
} from "./constraint-fence-audit";
import type { AtomicContributionEvidence } from "./contribution-evidence";
import {
  buildAcquireAtomicEdgeClaims,
  buildAssertAtomicEdgeClaimsOwned,
  buildDeleteStaleAtomicEdgeClaims,
  buildInsertEdgeIfEndpointsLiveWithCardinalityClaim,
  buildLockEdgeClaims,
  buildLockEdgeClaimTargets,
  buildPurgeEdgeClaims,
  buildReadEdgeClaimIncumbents,
  buildReadEdgeClaimTargets,
  buildTakeOverEdgeClaim,
  buildTakeOverEdgeClaimGuarded,
} from "./edge-claims";
import type {
  AtomicConvergeEdgesParams,
  ConvergeEdgeCreateParams,
} from "./edges";
import {
  buildAssertAtomicEdgeMutationPostimages,
  buildAtomicConvergeEdges,
  buildAtomicConvergeEdgesTombstoneRefusal,
  buildAtomicEdgeDeleteBatchWithSchemaFence,
  buildAtomicEdgeResolvedUpdateBatch,
  buildConvergeEdgeCreate,
  buildCountEdgesAtEndpoint,
  buildDeleteEdgesBatch,
  buildEdgeExistsBetween,
  buildFencedEdgeDelete,
  buildFindEdgesConnectedTo,
  buildFindEdgesConnectedToNodes,
  buildGetEdge,
  buildHardDeleteEdgesBatch,
  buildHardDeleteEdgesByNode,
  buildHardDeleteEdgesByNodes,
  buildInsertEdgeNoReturn,
  buildInsertEdgesBatch,
  buildInsertEdgesBatchReturning,
  buildInsertEdgesBatchReturningWithSchemaFence,
  buildInsertEdgesBatchWithSchemaFence,
  buildInsertEdgesDurableBatchReturning,
  buildLockEdgeBatchEndpointsWithSchemaFence,
  buildReadAtomicEdgeMutationPostimages,
  buildUpdateEdgePropsBatch,
  buildVerifiedEdgeResolvedUpdate,
} from "./edges";
import { buildFulltextSearch } from "./fulltext";
import { buildHybridSearchStatement, hybridCandidatesRef } from "./hybrid";
import {
  buildNodeDeleteCompletion,
  buildNodeDeleteRestriction,
  buildTombstoneLockedNodes,
} from "./node-delete-program";
import {
  buildAtomicNodeProjectionStatements,
  buildInsertNodeWithProjections,
} from "./node-projections";
import {
  buildAssertAtomicNodeMutationPostimages,
  buildAssertAtomicNodeProjectionEvidence,
  buildAtomicNodeBatchWithSchemaFence,
  buildAtomicNodeDeleteBatchWithSchemaFence,
  buildAtomicNodeReplacementBatchWithSchemaFence,
  buildAtomicNodeResolvedUpdateBatch,
  buildGetNode,
  buildHardDeleteNodesBatch,
  buildInsertNode,
  buildInsertNodeIfAbsent,
  buildInsertNodeIfAbsentWithSchemaFence,
  buildInsertNodeNoReturn,
  buildInsertNodesBatch,
  buildInsertNodesBatchReturning,
  buildInsertNodesBatchWithSchemaFence,
  buildInsertNodeWithSchemaFence,
  buildLockNodeIds,
  buildLockNodesForAtomicDeleteWithSchemaFence,
  buildReadAtomicNodeMutationPostimages,
  buildResolvedNodeUpdateBatch,
  buildUpdateNode,
  buildVerifiedNodeResolvedUpdate,
} from "./nodes";
import { createPrecompiledEdgeWrites } from "./precompiled-edge-write";
import { createPrecompiledNodeSetUpdate } from "./precompiled-node-set-update";
import { createPrecompiledNodeWriteStatements } from "./precompiled-node-write";
import { createPrecompiledReads } from "./precompiled-read";
import { createPrecompiledUniques } from "./precompiled-unique";
import {
  buildGetActiveSchema,
  buildGetActiveSchemaVersion,
  buildGetSchemaVersion,
  buildInsertSchema,
  buildSchemaFenceProbe,
  buildSetActiveSchema,
} from "./schema";
import {
  edgePrimaryKeyConstraint,
  liveNodeIdsSubquery,
  nodePrimaryKeyConstraint,
  type NodeRowLockClauses,
  type RowLockClause,
  type Tables,
} from "./shared";
import {
  buildCheckUnique,
  buildCheckUniqueBatch,
  buildDeleteUnique,
  buildHardDeleteUniquesByConcreteKind,
  buildHardDeleteUniquesByNode,
  buildHardDeleteUniquesByNodeIds,
  buildInsertUniqueBatch,
  buildOwnerClaimKeys,
  buildReleaseUniquesByOwner,
} from "./uniques";

/**
 * Binds an absent value as a SQL `NULL` literal rather than as a bound
 * parameter, so the column's own type drives the insert instead of the
 * driver having to infer a type for a null placeholder.
 */
function nullableText(value: string | undefined): SQL {
  return value === undefined ? sql`NULL` : sql`${value}`;
}

export type CommonOperationStrategy = Readonly<{
  atomicNodeProjectionFamilies: readonly AtomicNodeProjectionFamily[];
  /** Terminal NOT NULL sentinel shared by resolved mutation-set programs. */
  /**
   * The exact NOT NULL sentinels emitted by the closed edge-batch program.
   * Derive them from the same table definitions as the SQL so error
   * classification cannot drift when a physical column is renamed.
   */
  atomicEdgeRefusalConstraints: Readonly<{
    cardinality: Readonly<{ table: string; column: string }>;
    deleteIdentity: Readonly<{ table: string; column: string }>;
    durableIdentity: Readonly<{ table: string; column: string }>;
    endpoint: Readonly<{ table: string; column: string }>;
    mutationPostimage: Readonly<{ table: string; column: string }>;
    tombstoneConvergence: Readonly<{ table: string; column: string }>;
  }>;
  atomicNodeRefusalConstraints: Readonly<{
    deleteRestricted: Readonly<{ table: string; column: string }>;
    liveIdentity: Readonly<{ table: string; column: string }>;
    mutationPostimage: Readonly<{ table: string; column: string }>;
    projectionEvidence: Readonly<{ table: string; column: string }>;
  }>;
  /**
   * The nodes and edges PRIMARY KEY constraints, as the engine names them — the
   * only scope in which a driver duplicate-key failure means "this identity is
   * already taken" rather than "these values collide with another row's".
   *
   * Data rather than SQL, and a member of this interface rather than a lookup at
   * the classification site, so it is derived once from the same `tables` the
   * insert builders render and every dialect is forced by the type checker to
   * supply it.
   */
  primaryKeyConstraints: Readonly<{
    nodes: PrimaryKeyRelation;
    edges: PrimaryKeyRelation;
  }>;
  buildUpsertFulltext: (
    params: UpsertFulltextParams,
    timestamp: string,
  ) => readonly SQL[];
  buildDeleteFulltext: (params: DeleteFulltextParams) => readonly SQL[];
  buildDeleteFulltextByNode: (
    graphId: string,
    nodeKind: string,
    nodeId: string,
  ) => readonly SQL[];
  buildUpsertFulltextBatch: (
    params: UpsertFulltextBatchParams,
    timestamp: string,
  ) => readonly SQL[];
  buildDeleteFulltextBatch: (
    params: DeleteFulltextBatchParams,
  ) => readonly SQL[];
  buildFulltextSearch: (params: FulltextSearchParams) => SQL;
  /**
   * Composes the single-statement hybrid search: the caller supplies the
   * vector source SQL (strategy-owned); this member builds the fulltext
   * source over the same candidate set and fuses both via
   * {@link buildHybridSearchStatement}.
   */
  buildHybridSearch: (
    params: HybridSearchParams,
    vectorSql: SQL,
    vectorScoreDescending: boolean,
  ) => SQL;
  buildInsertNode: (params: InsertNodeParams, timestamp: string) => SQL;
  buildInsertNodeIfAbsent: (params: InsertNodeParams, timestamp: string) => SQL;
  buildInsertNodeIfAbsentWithSchemaFence: (
    params: InsertNodeParams,
    timestamp: string,
    schemaFence: SchemaWriteFenceParams,
    schemaLockClause: SQL,
  ) => SQL;
  buildInsertNodeWithSchemaFence: (
    params: InsertNodeParams,
    timestamp: string,
    schemaFence: SchemaWriteFenceParams,
    schemaLockClause: SQL,
  ) => SQL;
  buildInsertNodeWithProjections?: (
    params: InsertNodeParams,
    plan: ManagedNodeCreatePlan,
    timestamp: string,
    schemaLockClause?: SQL,
  ) => SQL | undefined;
  buildAtomicNodeProjectionStatements: (
    creates: readonly AtomicNodePostimageEntry[],
    updates: readonly AtomicNodeResolvedUpdateEntry[],
    timestamp: string,
    chunkSize: number,
  ) => readonly SQL[] | undefined;
  buildInsertNodeNoReturn: (params: InsertNodeParams, timestamp: string) => SQL;
  buildInsertNodesBatch: (
    params: readonly InsertNodeParams[],
    timestamp: string,
  ) => SQL;
  buildInsertNodesBatchReturning: (
    params: readonly InsertNodeParams[],
    timestamp: string,
  ) => SQL;
  buildInsertNodesBatchWithSchemaFence: (
    params: readonly InsertNodeParams[],
    timestamp: string,
    schemaFence: SchemaWriteFenceParams,
    schemaLockClause: SQL,
  ) => SQL;
  buildAtomicNodeBatchWithSchemaFence: (
    entries: readonly AtomicNodeBatchEntry[],
    timestamp: string,
    schemaFence: SchemaWriteFenceParams,
    schemaLockClause: SQL,
    resultMode: AtomicNodeBatchResultMode,
    writeGate?: SQL,
  ) => SQL;
  buildAtomicNodeReplacementBatchWithSchemaFence: (
    entries: readonly AtomicNodeReplacementEntry[],
    timestamp: string,
    schemaFence: SchemaWriteFenceParams,
    schemaLockClause: SQL,
    writeGate?: SQL,
  ) => SQL;
  /**
   * Takes the claims of an atomic node create. `ownerRowLock`, when stated,
   * locks the named nodes' rows (in the schema fence's graph, in kind and then
   * id code-point order) after the schema fence and before any claim row is
   * touched (see `buildAtomicNodeClaimUpsertWithSchemaFence`). A strategy that
   * ignores it takes the claims before the rows.
   */
  buildAtomicNodeClaimUpsertWithSchemaFence: (
    entries: readonly AtomicNodeClaimEntry<AtomicNodePostimageEntry>[],
    schemaFence: SchemaWriteFenceParams,
    schemaLockClause: SQL,
    ownerRowLock?: Readonly<{
      owners: readonly Readonly<{ kind: string; id: string }>[];
      rowLock: RowLockClause;
    }>,
  ) => SQL;
  buildAtomicNodeClaimGatePredicateWithSchemaFence: (
    entries: readonly AtomicNodeClaimEntry<AtomicNodePostimageEntry>[],
    schemaFence: SchemaWriteFenceParams,
    schemaLockClause: SQL,
  ) => SQL;
  buildAtomicNodeClaimCleanupWithSchemaFence: (
    entries: readonly AtomicNodeClaimEntry<AtomicNodePostimageEntry>[],
    schemaFence: SchemaWriteFenceParams,
    schemaLockClause: SQL,
  ) => SQL;
  buildAtomicDeletedNodeClaimReleaseWithSchemaFence: (
    input: Readonly<{
      graphId: string;
      kind: string;
      ids: readonly string[];
      timestamp: string;
    }>,
    schemaFence: SchemaWriteFenceParams,
    schemaLockClause: SQL,
  ) => SQL;
  /**
   * Releases every live claim of the listed owners (the pass before claims).
   * `ownerRowLock`, when stated, locks the owners' node rows before any claim
   * row is touched (see `buildAtomicNodeReplacementClaimReleaseWithSchemaFence`).
   */
  buildAtomicNodeReplacementClaimReleaseWithSchemaFence: (
    input: Readonly<{
      graphId: string;
      kind: string;
      ids: readonly string[];
      timestamp: string;
      ownerRowLock?: RowLockClause;
    }>,
    schemaFence: SchemaWriteFenceParams,
    schemaLockClause: SQL,
  ) => SQL;
  /**
   * Releases every live claim of the listed owners except `kept` (the pass
   * after the row statements). A member of its own, so a strategy written
   * before the keep list existed cannot release the claims its submission just
   * took through the first pass's builder. Optional: a strategy without it
   * declares no released claim family, so a node kind with claims takes the
   * portable replacement path instead of the atomic submission.
   */
  buildAtomicNodeReplacementClaimReleaseKeepingWithSchemaFence?: (
    input: Readonly<{
      graphId: string;
      kind: string;
      ids: readonly string[];
      timestamp: string;
      kept: readonly AtomicNodeClaimEntry<AtomicNodePostimageEntry>[];
    }>,
    schemaFence: SchemaWriteFenceParams,
    schemaLockClause: SQL,
  ) => SQL;
  buildGetNode: (graphId: string, kind: string, id: string) => SQL;
  buildGetNodes: (graphId: string, kind: string, ids: readonly string[]) => SQL;
  /**
   * The dialect's own spelling of each node-row lock (see `NodeRowLock`). The
   * operation backend passes these, or empty clauses, to the lock-bearing
   * builders below according to its resolved `NodeRowLockPlan`.
   */
  nodeRowLockClauses: NodeRowLockClauses;
  /** The `getNodes` read, ordered by id and locked by `rowLock`. */
  buildLockNodes: (
    graphId: string,
    kind: string,
    ids: readonly string[],
    rowLock: RowLockClause,
  ) => SQL;
  buildUpdateNode: (params: UpdateNodeParams, timestamp: string) => SQL;
  buildAtomicNodeResolvedUpdateBatch: (
    entries: readonly AtomicNodeResolvedUpdateEntry[],
    timestamp: string,
    schemaFence: SchemaWriteFenceParams,
    schemaLockClause: SQL,
  ) => SQL;
  /**
   * The same program as one statement, for one chunk and no sidecar.
   * `undefined` where the engine needs the separate statements; optional, so
   * a strategy written before it existed keeps them too.
   */
  buildVerifiedNodeResolvedUpdate?: (
    entries: readonly AtomicNodeResolvedUpdateEntry[],
    timestamp: string,
    schemaFence: SchemaWriteFenceParams,
    schemaLockClause: SQL,
  ) => SQL | undefined;
  buildAssertAtomicNodeMutationPostimages: (
    creates: readonly AtomicNodePostimageEntry[],
    updates: readonly AtomicNodeResolvedUpdateEntry[],
    timestamp: string,
    schemaFence: SchemaWriteFenceParams,
  ) => SQL;
  buildAssertAtomicNodeProjectionEvidence: (
    timestamp: string,
    evidence: readonly AtomicContributionEvidence[],
  ) => SQL;
  buildReadAtomicNodeMutationPostimages: (
    graphId: string,
    kind: string,
    ids: readonly string[],
    schemaFence: SchemaWriteFenceParams,
  ) => SQL;
  buildUpdateNodeSet: (
    params: CompareAndSetNodeParams | UpdateNodeSetParams,
    timestamp: string,
  ) => SQL;
  buildResolvedNodeUpdateBatch: (
    params: ResolvedNodeUpdateBatchParams,
    timestamp: string,
  ) => SQL;
  buildDeleteNode: (params: DeleteNodeParams, timestamp: string) => SQL;
  buildAtomicNodeDeleteBatchWithSchemaFence: (
    input: AtomicNodeDeleteBatchInput,
    timestamp: string,
    schemaLockClause: SQL,
  ) => SQL;
  /**
   * The node-delete program of an engine with row locks. Without it such an
   * engine offers no atomic node delete, and the Store deletes through its
   * portable path. The statements of `node-delete-program.ts` are one member
   * because none is safe without the others.
   */
  lockedNodeDelete?: Readonly<{
    /** Locks the live rows its ids name and tombstones exactly those. */
    buildTombstone: (
      input: AtomicNodeDeleteBatchInput,
      timestamp: string,
      schemaLockClause: SQL,
      rowLock: RowLockClause,
    ) => SQL;
    /** Refuses the program when a live edge names a row it tombstoned. */
    buildRestriction: (
      input: AtomicNodeDeleteBatchInput,
      timestamp: string,
    ) => SQL;
    /**
     * The restriction, claim release and fence probe as one statement, or
     * `undefined` for a dialect that must send them separately.
     */
    buildCompletion: (
      input: AtomicNodeDeleteBatchInput,
      timestamp: string,
      schemaLockClause: SQL,
    ) => SQL | undefined;
  }>;
  /** Locks node rows ahead of the statements of a program that write them. */
  buildLockNodesForAtomicDeleteWithSchemaFence: (
    input: AtomicNodeDeleteBatchInput,
    schemaLockClause: SQL,
    rowLock: RowLockClause,
  ) => SQL;
  buildSchemaFenceProbe: (
    params: SchemaWriteFenceParams,
    schemaLockClause: SQL,
  ) => SQL;
  buildHardDeleteNode: (params: HardDeleteNodeParams) => SQL;
  /** Optional: a strategy without it gets no `hardDeleteNodesBatch` member. */
  buildHardDeleteNodesBatch?: (params: HardDeleteNodesBatchParams) => SQL;
  buildInsertEdge: (params: InsertEdgeParams, timestamp: string) => SQL;
  buildInsertEdgeIfEndpointsLive: (
    params: InsertEdgeParams,
    timestamp: string,
    endpointLock: RowLockClause,
  ) => SQL;
  buildInsertEdgeIfEndpointsLiveWithSchemaFence: (
    params: InsertEdgeParams,
    timestamp: string,
    schemaFence: SchemaWriteFenceParams,
    schemaLockClause: SQL,
    endpointLock: RowLockClause,
  ) => SQL;
  /** Single-statement match-key convergence. */
  buildConvergeEdgeCreate?: (
    params: ConvergeEdgeCreateParams,
    endpointLock: RowLockClause,
  ) => SQL;
  /** Closed-program durable convergence and its tombstone revival leg. */
  buildAtomicConvergeEdges?: (
    params: AtomicConvergeEdgesParams,
    endpointLock: RowLockClause,
  ) => SQL;
  buildAtomicConvergeEdgesTombstoneRefusal?: (
    params: Omit<AtomicConvergeEdgesParams, "timestamp">,
  ) => SQL;
  /** PostgreSQL transaction-only claim + endpoint + edge write. */
  buildInsertEdgeIfEndpointsLiveWithCardinalityClaim?: (
    params: InsertEdgeParams,
    claim: ClaimEdgeCardinalityParams,
    timestamp: string,
    endpointLock: RowLockClause,
  ) => SQL;
  /**
   * One statement per cardinality group in the chunk — see
   * `buildDeleteStaleAtomicEdgeClaims`. A chunk of one edge kind, the ordinary
   * case, renders exactly one.
   */
  buildDeleteStaleAtomicEdgeClaims: (
    entries: readonly ClaimEdgeCardinalityParams[],
    schemaFence: SchemaWriteFenceParams,
    schemaLockClause: SQL,
  ) => readonly SQL[];
  buildAcquireAtomicEdgeClaims: (
    entries: readonly ClaimEdgeCardinalityParams[],
    timestamp: string,
    schemaFence: SchemaWriteFenceParams,
    schemaLockClause: SQL,
  ) => readonly SQL[];
  buildAssertAtomicEdgeClaimsOwned: (
    entries: readonly ClaimEdgeCardinalityParams[],
    timestamp: string,
    schemaFence: SchemaWriteFenceParams,
    schemaLockClause: SQL,
  ) => readonly SQL[];
  buildInsertEdgeNoReturn: (params: InsertEdgeParams, timestamp: string) => SQL;
  buildInsertEdgesBatch: (
    params: readonly InsertEdgeParams[],
    timestamp: string,
  ) => SQL;
  buildInsertEdgesBatchReturning: (
    params: readonly InsertEdgeParams[],
    timestamp: string,
  ) => SQL;
  buildInsertEdgesBatchWithSchemaFence: (
    params: readonly InsertEdgeParams[],
    timestamp: string,
    schemaFence: SchemaWriteFenceParams,
    schemaLockClause: SQL,
    endpointLock: RowLockClause,
  ) => SQL;
  buildInsertEdgesBatchReturningWithSchemaFence: (
    params: readonly InsertEdgeParams[],
    timestamp: string,
    schemaFence: SchemaWriteFenceParams,
    schemaLockClause: SQL,
    endpointLock: RowLockClause,
  ) => SQL;
  buildInsertEdgesDurableBatchReturning: (
    params: readonly InsertEdgeParams[],
    timestamp: string,
  ) => SQL;
  buildGetEdge: (graphId: string, id: string) => SQL;
  buildGetEdges: (graphId: string, ids: readonly string[]) => SQL;
  /**
   * The `getEdges` read, ordered by id and locked as an update locks. Without
   * it the backend has no `lockEdges`, and an edge update states the props it
   * read instead.
   */
  buildLockEdges?: (graphId: string, ids: readonly string[]) => SQL;
  buildUpdateEdge: (params: UpdateEdgeParams, timestamp: string) => SQL;
  /**
   * The same program as one statement, for one chunk and no sidecar.
   * `undefined` where the engine needs the separate statements; optional, so
   * a strategy written before it existed keeps them too.
   */
  buildVerifiedEdgeResolvedUpdate?: (
    entries: readonly AtomicEdgeResolvedUpdateEntry[],
    timestamp: string,
    schemaFence: SchemaWriteFenceParams,
    schemaLockClause: SQL,
    rowLock?: RowLockClause,
  ) => SQL | undefined;
  /**
   * The delete program as one statement, on the same terms.
   *
   * A builder of a write that can reach several edges takes the row lock of an
   * engine that has one, and locks the rows in id order before it changes any.
   */
  buildFencedEdgeDelete?: (
    input: AtomicEdgeDeleteBatchInput,
    timestamp: string,
    schemaLockClause: SQL,
    rowLock?: RowLockClause,
  ) => SQL | undefined;
  buildAtomicEdgeResolvedUpdateBatch: (
    entries: readonly AtomicEdgeResolvedUpdateEntry[],
    timestamp: string,
    schemaFence: SchemaWriteFenceParams,
    schemaLockClause: SQL,
    rowLock?: RowLockClause,
  ) => SQL;
  buildAssertAtomicEdgeMutationPostimages: (
    creates: readonly InsertEdgeParams[],
    updates: readonly AtomicEdgeResolvedUpdateEntry[],
    timestamp: string,
    schemaFence: SchemaWriteFenceParams,
  ) => SQL;
  buildReadAtomicEdgeMutationPostimages: (
    graphId: string,
    ids: readonly string[],
    schemaFence: SchemaWriteFenceParams,
  ) => SQL;
  buildDeleteEdge: (params: DeleteEdgeParams, timestamp: string) => SQL;
  /** Absent, the store updates a set of edges one at a time. */
  buildUpdateEdgePropsBatch?: (
    params: UpdateEdgePropsBatchParams,
    timestamp: string,
  ) => SQL;
  buildDeleteEdgesBatch: (
    params: DeleteEdgesBatchParams,
    timestamp: string,
    rowLock?: RowLockClause,
  ) => SQL;
  buildAtomicEdgeDeleteBatchWithSchemaFence: (
    input: AtomicEdgeDeleteBatchInput,
    timestamp: string,
    schemaLockClause: SQL,
    rowLock?: RowLockClause,
  ) => SQL;
  buildHardDeleteEdge: (params: HardDeleteEdgeParams) => SQL;
  buildHardDeleteEdgesBatch: (
    params: DeleteEdgesBatchParams,
    rowLock?: RowLockClause,
  ) => SQL;
  buildHardDeleteEdgesByNode: (
    graphId: string,
    nodeKind: string,
    nodeId: string,
    rowLock?: RowLockClause,
  ) => SQL;
  /** Optional, with {@link buildHardDeleteNodesBatch}. */
  buildHardDeleteEdgesByNodes?: (
    graphId: string,
    nodeKind: string,
    nodeIds: readonly string[],
    rowLock?: RowLockClause,
  ) => SQL;
  buildCountEdgesAtEndpoint: (params: CountEdgesAtEndpointParams) => SQL;
  buildEdgeExistsBetween: (params: EdgeExistsBetweenParams) => SQL;
  buildFindEdgesConnectedTo: (params: FindEdgesConnectedToParams) => SQL;
  /** Optional: a strategy without it gets no `findEdgesConnectedToNodes`. */
  buildFindEdgesConnectedToNodes?: (
    params: FindEdgesConnectedToNodesParams,
    nodeIds: readonly string[],
  ) => SQL;
  buildFindNodesByKind: (params: FindNodesByKindParams) => SQL;
  buildFindNodesAcrossKinds?: (params: FindRowsAcrossKindsParams) => SQL;
  buildCountNodesByKind: (params: CountNodesByKindParams) => SQL;
  buildFindEdgesByKind: (params: FindEdgesByKindParams) => SQL;
  buildFindActiveEdgesBySourceV1?: (
    params: Readonly<{
      graphId: string;
      edgeKind: string;
      fromKind: string;
      fromId: string;
    }>,
  ) => SQL;
  buildFindEdgesByMatchIdentity?: (
    params: Readonly<{
      graphId: string;
      identities: readonly Readonly<{
        kind: string;
        name: string;
        key: string;
      }>[];
    }>,
  ) => SQL;
  buildFindEdgesAcrossKinds?: (params: FindRowsAcrossKindsParams) => SQL;
  /**
   * Interface member rather than an optional one: every dialect must supply
   * an endpoint-set read, so the operation can never be silently skipped by a
   * dialect that forgot it. Both bundled dialects get it from the shared
   * builder.
   */
  buildFindEdgesByEndpointSet: (
    params: FindEdgesByEndpointSetParams,
    endpointIds: readonly string[],
  ) => SQL;
  buildFindEdgesByHeterogeneousEndpointSet: (
    params: FindEdgesByHeterogeneousEndpointSetParams,
    endpoints: FindEdgesByHeterogeneousEndpointSetParams["endpoints"],
    edgeKinds: readonly string[],
  ) => SQL;
  buildCountEdgesByKind: (params: CountEdgesByKindParams) => SQL;
  buildInsertUnique: (params: InsertUniqueParams) => SQL;
  buildInsertUniqueBatch: (entries: readonly InsertUniqueParams[]) => SQL;
  buildDeleteUnique: (params: DeleteUniqueParams, timestamp: string) => SQL;
  buildReleaseUniquesByOwner: (
    params: ReleaseUniquesByOwnerParams,
    timestamp: string,
  ) => SQL;
  buildOwnerClaimKeys: (params: OwnerClaimKeysParams) => SQL;
  buildHardDeleteUniquesByNode: (
    graphId: string,
    concreteKind: string,
    nodeId: string,
  ) => SQL;
  buildHardDeleteUniquesByNodeIds: (
    params: HardDeleteUniquesByNodeIdsParams,
  ) => SQL;
  /**
   * Dialect-independent by construction — the fragment names only the
   * relation and two columns, so the store-side kind-removal cleanup compiles
   * the identical predicate through its own execution path.
   */
  buildHardDeleteUniquesByConcreteKind: (
    params: HardDeleteUniquesByConcreteKindParams,
  ) => SqlFragment;
  buildCheckUnique: (params: CheckUniqueParams) => SQL;
  buildCheckUniqueBatch: (params: CheckUniqueBatchParams) => SQL;
  /** Optional, so a strategy written without it still builds a backend. */
  buildFindUniqueHolders?: (params: FindUniqueHoldersParams) => SQL;
  /**
   * The edge-claim statements, in the order the driver issues them: the
   * decision-free lock that reports the committed holder, the incumbent read
   * for claims no read probe covers, then — only for a foreign holder — the
   * conditional takeover. Members of this interface rather than dialect
   * helpers, so the type checker forces both dialects to have them.
   */
  buildLockEdgeClaims: (
    entries: readonly ClaimEdgeCardinalityParams[],
    timestamp: string,
  ) => SQL;
  buildReadEdgeClaimIncumbents: (
    entries: readonly ClaimEdgeCardinalityParams[],
  ) => readonly SQL[];
  buildLockEdgeClaimGuarded: (
    params: ClaimEdgeCardinalityParams,
    timestamp: string,
  ) => SQL;
  buildTakeOverEdgeClaim: (
    params: ClaimEdgeCardinalityParams,
    timestamp: string,
  ) => SQL;
  buildTakeOverEdgeClaimGuarded: (
    params: ClaimEdgeCardinalityParams,
    timestamp: string,
  ) => SQL;
  buildPurgeEdgeClaims: (params: PurgeEdgeClaimsParams) => SQL;
  /**
   * Present only on a dialect whose purge takes row locks: the two halves of
   * the global lock order a purge spanning several statements needs (see
   * `buildLockEdgeClaimTargets`). An engine that admits one writer at a time
   * has no lock order to keep and pays no statement for one.
   */
  claimPurgeLockOrder?: Readonly<{
    buildReadEdgeClaimTargets: (params: PurgeEdgeClaimsParams) => SQL;
    buildLockEdgeClaimTargets: (
      graphId: string,
      targets: readonly Readonly<{ axis: string; key: string }>[],
    ) => SQL;
  }>;
  /**
   * The three read-only fence-audit statements, one per constraint family.
   * Members of this interface for the same reason the claim statements are:
   * the type checker forces both dialects to have them, so a family cannot be
   * audited on one backend and silently skipped on the other.
   */
  buildContendedUniqueRowAudit: (
    graphId: string,
    constraintNames: readonly string[],
  ) => SQL;
  buildContendedEdgeRowAudit: (
    graphId: string,
    ref: EdgeCardinalityAxisRef,
    edgeKinds: readonly string[],
  ) => SQL;
  /**
   * The composition variant of {@link buildContendedEdgeRowAudit}:
   * the peer test is the oriented two-arm union
   * {@link file://./edge-claims.ts claimHolderTerms} folds a write's
   * liveness predicate over, not exact-kind equality — the composition axis is
   * relation-wide, so two different realizing edge kinds must be found
   * contending for one part.
   */
  buildContendedCompositionEdgeRowAudit: (
    graphId: string,
    ref: EdgeCardinalityAxisRef,
    holders: CompositionClaimScope["holders"],
    reportedEdgeKinds: readonly string[],
  ) => SQL;
  buildDisjointOverlapAudit: (
    graphId: string,
    kinds: readonly [string, string],
  ) => SQL;
  /**
   * The fourth read-only fence-audit statement: live edges of one kind
   * whose endpoints match no declared pair. A member for the same reason
   * the other three are — the type checker forces both dialects to have it.
   */
  buildMisassignedEdgeEndpointAudit: (
    graphId: string,
    edgeKind: string,
    allowedPairs: readonly (readonly [string, string])[],
  ) => SQL;
  buildGetActiveSchema: (graphId: string) => SQL;
  /**
   * PostgreSQL-only dependent schema-row + graph-advisory fence. `fenceSql`
   * is the resolved fence target's own spelling — never spelled by this
   * builder itself — so the fused statement and the portable lock sites a
   * derived profile's `FenceSql` override backs always exclude on the same
   * key.
   */
  buildLockSchemaVersionAndGraphWrite?: (
    params: SchemaGraphWriteFenceParams,
    advisoryLockNamespace: string,
    fenceSql: FenceSql,
  ) => SQL;
  buildInsertSchema: (params: InsertSchemaParams, timestamp: string) => SQL;
  buildGetSchemaVersion: (graphId: string, version: number) => SQL;
  buildSetActiveSchema: (
    graphId: string,
    version: number,
  ) => Readonly<{ activateVersion: SQL; deactivateAll: SQL }>;
  /**
   * Write one contribution marker row outright (no conflict clause), for
   * the transaction-scoped stamp a destructive rebuild commits alongside
   * the DDL that produced it.
   */
  buildInsertContributionMaterialization: (
    params: RecordContributionMaterializationParams,
  ) => SQL;
  buildDeleteContributionMaterialization: (
    identity: ContributionMaterializationIdentity,
  ) => SQL;
  buildTableExists: (tableName: string) => SQL;
  buildClearGraph: (
    graphId: string,
    options?: Readonly<{ preserveContributionMaterializations?: boolean }>,
  ) => readonly ClearGraphStatement[];
}>;

/** The node-delete statements a strategy for an engine with row locks supplies. */
export type LockedNodeDeleteStatements = NonNullable<
  CommonOperationStrategy["lockedNodeDelete"]
>;

/** Internal SQL builders used by the bundled atomic programs. Custom engine
 * profiles implement CommonOperationStrategy and do not acquire this contract. */
export type BundledOperationStrategy = CommonOperationStrategy &
  Readonly<{
    /** The active schema version alone, without its stored document. */
    buildGetActiveSchemaVersion: (graphId: string) => SQL;
    buildLockEdgeBatchEndpointsWithSchemaFence: (
      params: readonly InsertEdgeParams[],
      timestamp: string,
      schemaFence: SchemaWriteFenceParams,
      schemaLockClause: SQL,
      endpointLock: RowLockClause,
    ) => SQL | undefined;
  }>;

/**
 * Vector embedding operations are no longer part of the dialect operation
 * strategy: the active {@link VectorStrategy} owns all embedding storage
 * and SQL (upsert / delete / search / index lifecycle) per-`(kind, field)`,
 * so both dialects share the same operation strategy shape.
 */
export type SqliteOperationStrategy = BundledOperationStrategy;

export type PostgresOperationStrategy = BundledOperationStrategy;

type TableOperationBuilder = (tables: Tables, ...args: never[]) => SQL;

type DialectOperationBuilder = (
  tables: Tables,
  dialect: SqlDialect,
  ...args: never[]
) => SQL;

type BoundDialectOperationBuilderMap<
  TBuilders extends Readonly<Record<string, DialectOperationBuilder>>,
> = Readonly<{
  [K in keyof TBuilders]: TBuilders[K] extends (
    (tables: Tables, dialect: SqlDialect, ...args: infer TArguments) => SQL
  ) ?
    (...args: TArguments) => SQL
  : never;
}>;

function bindDialectOperationBuilders<
  TBuilders extends Readonly<Record<string, DialectOperationBuilder>>,
>(
  tables: Tables,
  dialect: SqlDialect,
  builders: TBuilders,
): BoundDialectOperationBuilderMap<TBuilders> {
  const boundEntries = Object.entries(builders).map(
    ([name, builder]) =>
      [
        name,
        (...args: never[]): SQL => builder(tables, dialect, ...args),
      ] as const,
  );
  return Object.fromEntries(
    boundEntries,
  ) as BoundDialectOperationBuilderMap<TBuilders>;
}

type TableOperationBuilderMap = Readonly<Record<string, TableOperationBuilder>>;

type BoundTableOperationBuilderMap<TBuilders extends TableOperationBuilderMap> =
  Readonly<{
    [K in keyof TBuilders]: TBuilders[K] extends (
      (tables: Tables, ...args: infer TArguments) => SQL
    ) ?
      (...args: TArguments) => SQL
    : never;
  }>;

function bindTableOperationBuilders<TBuilders extends TableOperationBuilderMap>(
  tables: Tables,
  builders: TBuilders,
): BoundTableOperationBuilderMap<TBuilders> {
  const boundEntries = Object.entries(builders).map(([name, builder]) => {
    function boundBuilder(...args: never[]): SQL {
      return builder(tables, ...args);
    }

    return [name, boundBuilder] as const;
  });

  return Object.fromEntries(
    boundEntries,
  ) as BoundTableOperationBuilderMap<TBuilders>;
}

/** The builders whose statement binds its rows or ids as the dialect takes them. */
const DIALECT_OPERATION_BUILDERS = {
  buildInsertNodesBatch,
  buildInsertNodesBatchReturning,
  buildInsertNodesBatchWithSchemaFence,
  buildAtomicNodeBatchWithSchemaFence,
  buildAtomicNodeReplacementBatchWithSchemaFence,
  buildInsertEdgesBatch,
  buildInsertEdgesBatchReturning,
  buildInsertEdgesDurableBatchReturning,
  buildAtomicNodeClaimGatePredicateWithSchemaFence,
  buildAtomicNodeClaimCleanupWithSchemaFence,
  buildAssertAtomicNodeMutationPostimages,
  buildReadAtomicNodeMutationPostimages,
} as const satisfies Readonly<Record<string, DialectOperationBuilder>>;

const COMMON_TABLE_OPERATION_BUILDERS = {
  buildInsertNode,
  buildInsertNodeIfAbsent,
  buildInsertNodeIfAbsentWithSchemaFence,
  buildInsertNodeWithSchemaFence,
  buildInsertNodeNoReturn,
  buildGetNode,
  buildUpdateNode,
  buildAtomicNodeResolvedUpdateBatch,
  buildResolvedNodeUpdateBatch,
  buildAssertAtomicNodeProjectionEvidence,
  buildHardDeleteNodesBatch,
  buildInsertEdgeNoReturn,
  buildGetEdge,
  buildAssertAtomicEdgeMutationPostimages,
  buildReadAtomicEdgeMutationPostimages,
  buildUpdateEdgePropsBatch,
  buildCountEdgesAtEndpoint,
  buildEdgeExistsBetween,
  buildFindEdgesConnectedTo,
  buildFindEdgesConnectedToNodes,
  buildFindNodesByKind,
  buildFindNodesAcrossKinds,
  buildCountNodesByKind,
  buildFindEdgesByKind,
  buildFindActiveEdgesBySourceV1,
  buildFindEdgesByMatchIdentity,
  buildFindEdgesAcrossKinds,
  buildFindEdgesByEndpointSet,
  buildFindEdgesByHeterogeneousEndpointSet,
  buildCountEdgesByKind,
  buildDeleteUnique,
  buildReleaseUniquesByOwner,
  buildOwnerClaimKeys,
  buildHardDeleteUniquesByNode,
  buildHardDeleteUniquesByNodeIds,
  buildCheckUnique,
  buildCheckUniqueBatch,
  buildGetSchemaVersion,
} as const satisfies TableOperationBuilderMap;

/**
 * `CommonOperationStrategy.buildTableExists`'s per-dialect query, keyed by
 * dialect rather than switched on it — the same shape
 * `SCHEMA_DIALECT_STRATEGIES` (operations/schema.ts) and
 * `EXISTING_COLUMN_QUALIFIERS` (operations/shared.ts) already use for a
 * decision one shared function must make for both dialects.
 */
const TABLE_EXISTS_QUERIES = {
  // `pg_table_is_visible` resolves visibility through the session
  // `search_path` — exactly how the unqualified DELETE / ANALYZE this probe
  // guards resolves `tableName`. Scoping to `current_schema()` instead would
  // report the table missing whenever it lives in a search_path schema that
  // is not the current one (a shared-schema / multi-tenant deployment),
  // skipping a statement that would in fact have hit the table — a guard
  // narrower than what it protects.
  // The template's inner-line indentation (12/14/12 spaces) is pinned to
  // match the exact text the prior `switch`-based implementation emitted —
  // see tests/engine-profile-parity.test.ts's tableExists-probe pins — not
  // this object literal's own 2-space nesting.
  // eslint-disable-next-line unicorn/template-indent -- this SQL text is snapshot-asserted verbatim (tests/engine-profile-parity.test.ts); autofix would reindent it to this object literal's nesting depth and change the captured statement text.
  postgres: (tableName: string): SQL => sql`
            SELECT c.relname AS table_name
            FROM pg_catalog.pg_class AS c
            WHERE c.relname = ${tableName}
              AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
              AND pg_catalog.pg_table_is_visible(c.oid)
            LIMIT 1
          `,
  sqlite: (tableName: string): SQL =>
    sql`SELECT name AS table_name FROM sqlite_master WHERE type IN ('table', 'view') AND name = ${tableName}`,
} satisfies Record<SqlDialect, (tableName: string) => SQL>;

/**
 * PostgreSQL must lock the complete version-eligible set before the outer
 * count gate can admit any update. SQLite owns its single writer before this
 * statement runs, so its token is deliberately empty.
 */
const RESOLVED_NODE_UPDATE_LOCK_CLAUSES = {
  // `NO KEY UPDATE`, not `UPDATE`: the batch rewrites only props and the
  // version, and the stronger lock would conflict with the `FOR KEY SHARE` an
  // edge write holds on its endpoints, so a batch update and an edge write
  // locking each other's rows in opposite orders deadlocked. It still
  // conflicts with every other writer of the row, delete included.
  postgres: sql`FOR NO KEY UPDATE`,
  sqlite: sql.empty(),
} satisfies Record<SqlDialect, SQL>;

/**
 * The lock a claim purge takes on the rows it is about to delete, in
 * claim-target order (see `buildPurgeEdgeClaims`). SQLite owns its single
 * writer before the statement runs, so its token is deliberately empty.
 */
const CLAIM_PURGE_LOCK_CLAUSES = {
  postgres: sql`FOR UPDATE`,
  sqlite: sql.empty(),
} satisfies Record<SqlDialect, SQL>;

/** Whether a claim purge locks rows at all, and so has a lock order to keep. */
const CLAIM_PURGE_LOCKS_ROWS = {
  postgres: true,
  sqlite: false,
} satisfies Record<SqlDialect, boolean>;

function postgresRowLock(
  strength: "FOR KEY SHARE" | "FOR NO KEY UPDATE" | "FOR UPDATE",
) {
  return (of?: readonly string[]): SQL =>
    of === undefined || of.length === 0 ?
      sql.raw(strength)
    : sql.raw(
        `${strength} OF ${of.map((alias) => `"${alias.replaceAll('"', '""')}"`).join(", ")}`,
      );
}

const EMPTY_ROW_LOCK: RowLockClause = () => sql.empty();

/**
 * Clauses that lock nothing: for an engine that admits one writer at a time,
 * and for a backend whose node-row locks are fence rows taken before the
 * statement (see `NodeRowLockPlan`).
 */
export const NO_NODE_ROW_LOCK_CLAUSES: NodeRowLockClauses = {
  edgeEndpoint: EMPTY_ROW_LOCK,
  delete: EMPTY_ROW_LOCK,
  update: EMPTY_ROW_LOCK,
};

/**
 * The node-row lock pairing that keeps a live edge from naming a deleted
 * endpoint (see `NodeRowLock`). PostgreSQL takes the locks a foreign key's
 * referential check pairs with a referenced-row delete: an edge write holds
 * `FOR KEY SHARE` on both endpoints, which no ordinary node update conflicts
 * with, and a delete takes `FOR UPDATE` before it reads connected edges. A
 * node update's planning read takes `FOR NO KEY UPDATE`: it excludes every
 * other writer of the row, delete included, and not an edge write's
 * `FOR KEY SHARE`, exactly as the update's own `UPDATE` statement would.
 * SQLite admits one writer before any statement runs, so all are empty.
 */
export const NODE_ROW_LOCK_CLAUSES = {
  postgres: {
    edgeEndpoint: postgresRowLock("FOR KEY SHARE"),
    delete: postgresRowLock("FOR UPDATE"),
    update: postgresRowLock("FOR NO KEY UPDATE"),
  },
  sqlite: NO_NODE_ROW_LOCK_CLAUSES,
} satisfies Record<SqlDialect, NodeRowLockClauses>;

const NODE_WRITE_DIALECT_COMPILERS = {
  postgres: new PgDialect(),
  sqlite: new SQLiteSyncDialect(),
} as const;

type NodeWriteSqlCompiler = (query: SQL) => Readonly<{
  sql: string;
  params: readonly unknown[];
}>;

type NodeInsertBuilders = Pick<
  CommonOperationStrategy,
  "buildInsertNode" | "buildInsertNodeWithSchemaFence"
>;

// The compiler and templates belong to the exact factory strategy. Its
// methods can still be replaced after an operation family has been bound.
const bundledNodeInsertBuilders = new WeakMap<
  CommonOperationStrategy,
  NodeInsertBuilders
>();

function registerNodeInsertBuilders(
  strategy: CommonOperationStrategy,
  precompiled: ReturnType<typeof createPrecompiledNodeWriteStatements>,
): void {
  const { buildInsertNode, buildInsertNodeWithSchemaFence } = strategy;
  bundledNodeInsertBuilders.set(
    strategy,
    Object.freeze({
      buildInsertNode(params, timestamp) {
        const build = strategy.buildInsertNode;
        return build === buildInsertNode ?
            precompiled.insertNode(params, timestamp)
          : build.call(strategy, params, timestamp);
      },
      buildInsertNodeWithSchemaFence(
        params,
        timestamp,
        schemaFence,
        schemaLockClause,
      ) {
        const build = strategy.buildInsertNodeWithSchemaFence;
        return build === buildInsertNodeWithSchemaFence ?
            precompiled.insertNodeWithSchemaFence(
              params,
              timestamp,
              schemaFence,
              schemaLockClause,
            )
          : build.call(
              strategy,
              params,
              timestamp,
              schemaFence,
              schemaLockClause,
            );
      },
    } satisfies NodeInsertBuilders),
  );
}

export function resolveNodeInsertBuilders(
  strategy: CommonOperationStrategy,
): NodeInsertBuilders {
  return bundledNodeInsertBuilders.get(strategy) ?? strategy;
}

function createCommonOperationStrategy(
  tables: Tables,
  dialect: SqlDialect,
  fulltextStrategy: FulltextStrategy | undefined,
  vectorStrategy: VectorStrategy | undefined,
  compileNodeWriteSql?: NodeWriteSqlCompiler,
): Readonly<{
  strategy: BundledOperationStrategy;
  precompiledNodeWrite: ReturnType<typeof createPrecompiledNodeWriteStatements>;
}> {
  const tableOperations = bindTableOperationBuilders(
    tables,
    COMMON_TABLE_OPERATION_BUILDERS,
  );
  const dialectOperations = bindDialectOperationBuilders(
    tables,
    dialect,
    DIALECT_OPERATION_BUILDERS,
  );
  const compileStatement: StatementCompiler =
    compileNodeWriteSql ??
    ((query) => NODE_WRITE_DIALECT_COMPILERS[dialect].sqlToQuery(query));
  const precompiledNodeWrite = createPrecompiledNodeWriteStatements(
    tables,
    compileStatement,
    (graphId, placeholder) =>
      buildGetActiveSchema(tables, graphId, dialect, placeholder),
    (graphId, placeholder) =>
      buildGetActiveSchemaVersion(tables, graphId, dialect, placeholder),
  );
  const fulltextTable = tables.fulltextTableName;
  const contributionMaterializations = tables.contributionMaterializations;

  // All fulltext write SQL is owned by the active strategy — so swapping
  // to pg_trgm / ParadeDB / pgroonga swaps the full CRUD pipeline, not
  // just the read-side fragments.
  const fulltextBuilders = {
    buildAtomicNodeProjectionStatements: (
      creates: readonly AtomicNodePostimageEntry[],
      updates: readonly AtomicNodeResolvedUpdateEntry[],
      timestamp: string,
      chunkSize: number,
    ): readonly SQL[] | undefined =>
      buildAtomicNodeProjectionStatements(
        creates,
        updates,
        timestamp,
        dialect,
        fulltextTable,
        fulltextStrategy,
        vectorStrategy,
        chunkSize,
      ),
    buildUpsertFulltext: (
      params: UpsertFulltextParams,
      timestamp: string,
    ): readonly SQL[] =>
      (
        fulltextStrategy?.buildUpsert(fulltextTable, params, timestamp) ?? []
      ).map((statement) => toDrizzleSql(statement, dialect)),
    buildDeleteFulltext: (params: DeleteFulltextParams): readonly SQL[] =>
      (fulltextStrategy?.buildDelete(fulltextTable, params) ?? []).map(
        (statement) => toDrizzleSql(statement, dialect),
      ),
    buildDeleteFulltextByNode: (
      graphId: string,
      nodeKind: string,
      nodeId: string,
    ): readonly SQL[] =>
      (
        fulltextStrategy?.buildDelete(fulltextTable, {
          graphId,
          nodeKind,
          nodeId,
        }) ?? []
      ).map((statement) => toDrizzleSql(statement, dialect)),
    buildUpsertFulltextBatch: (
      params: UpsertFulltextBatchParams,
      timestamp: string,
    ): readonly SQL[] =>
      (
        fulltextStrategy?.buildBatchUpsert(fulltextTable, params, timestamp) ??
        []
      ).map((statement) => toDrizzleSql(statement, dialect)),
    buildDeleteFulltextBatch: (
      params: DeleteFulltextBatchParams,
    ): readonly SQL[] =>
      (fulltextStrategy?.buildBatchDelete(fulltextTable, params) ?? []).map(
        (statement) => toDrizzleSql(statement, dialect),
      ),
    buildFulltextSearch: (params: FulltextSearchParams): SQL =>
      buildFulltextSearch(
        fulltextTable,
        params,
        requireDefined(
          fulltextStrategy,
          "buildFulltextSearch requires an active fulltext strategy",
        ),
        dialect,
        // Store-compiled candidates (predicates + subclass + currency)
        // take precedence; the live-node default covers direct backend use.
        params.candidates ??
          liveNodeIdsSubquery(
            tables.nodes,
            params.graphId,
            params.nodeKind,
            nowIso(),
          ),
      ),
    buildHybridSearch: (
      params: HybridSearchParams,
      vectorSql: SQL,
      vectorScoreDescending: boolean,
    ): SQL => {
      const candidates =
        params.candidates ??
        liveNodeIdsSubquery(
          tables.nodes,
          params.graphId,
          params.nodeKind,
          nowIso(),
        );
      const fulltextSql = buildFulltextSearch(
        fulltextTable,
        {
          graphId: params.graphId,
          nodeKind: params.nodeKind,
          query: params.fulltext.query,
          limit: params.fulltext.k,
          ...(params.fulltext.mode === undefined ?
            {}
          : { mode: params.fulltext.mode }),
          ...(params.fulltext.language === undefined ?
            {}
          : { language: params.fulltext.language }),
          ...(params.fulltext.minScore === undefined ?
            {}
          : { minScore: params.fulltext.minScore }),
          ...(params.fulltext.includeSnippets === undefined ?
            {}
          : { includeSnippets: params.fulltext.includeSnippets }),
        },
        requireDefined(
          fulltextStrategy,
          "buildHybridSearch requires an active fulltext strategy",
        ),
        dialect,
        // Reference, not copy: the statement evaluates the shared
        // tg_hybrid_cand CTE once for both legs.
        hybridCandidatesRef(),
      );
      return buildHybridSearchStatement({
        candidatesSql:
          isSqlFragment(candidates) ?
            toDrizzleSql(candidates, dialect)
          : candidates,
        vectorSql,
        vectorScoreDescending,
        fulltextSql,
        nodes: tables.nodes,
        dialect,
        graphId: params.graphId,
        nodeKind: params.nodeKind,
        fusionK: params.fusion.k,
        vectorWeight: params.fusion.vectorWeight,
        fulltextWeight: params.fusion.fulltextWeight,
        limit: params.limit,
        offset: params.offset ?? 0,
      });
    },
  };

  /**
   * States one contribution marker row outright: every column takes the
   * supplied value whether or not a row already exists.
   *
   * Deliberately not the top-level backend's upsert, which COALESCEs
   * `materialized_at` so a *failed* re-attempt cannot erase an earlier
   * success. That rule is right when the attempt may have failed and
   * wrong for a completed destructive rebuild, whose whole point is that
   * the storage is new — the recorded timestamp must be the rebuild's,
   * not the shape it replaced.
   *
   * One statement rather than a delete/insert pair so the row is never
   * momentarily absent inside the transaction, and so a concurrent
   * `repairContributions()` racing the same identity resolves as a
   * conflict rather than a primary-key violation that would roll the
   * whole rebuild back.
   *
   * Dialect-shared: the composite primary key is the conflict target on
   * both engines, and the ISO timestamps bind straight into SQLite's TEXT
   * and Postgres' TIMESTAMPTZ columns, the same way every other write
   * builder here passes `nowIso()` through.
   */
  function buildInsertContributionMaterialization(
    params: RecordContributionMaterializationParams,
  ): SQL {
    return sql`
      INSERT INTO ${contributionMaterializations}
        (graph_id, logical_name, owner, table_name, signature,
         materialized_at, last_attempted_at, last_error)
      VALUES (
        ${params.graphId}, ${params.logicalName}, ${params.owner},
        ${params.tableName}, ${params.signature},
        ${nullableText(params.materializedAt)}, ${params.attemptedAt},
        ${nullableText(params.error)}
      )
      ON CONFLICT (graph_id, logical_name, owner, table_name) DO UPDATE SET
        signature = excluded.signature,
        materialized_at = excluded.materialized_at,
        last_attempted_at = excluded.last_attempted_at,
        last_error = excluded.last_error
    `;
  }

  function buildDeleteContributionMaterialization(
    identity: ContributionMaterializationIdentity,
  ): SQL {
    return sql`
      DELETE FROM ${contributionMaterializations}
      WHERE graph_id = ${identity.graphId}
        AND logical_name = ${identity.logicalName}
        AND owner = ${identity.owner}
        AND table_name = ${identity.tableName}
    `;
  }

  const nodePropsNotNullConstraint = {
    table: getTableName(tables.nodes),
    column: tables.nodes.props.name,
  } as const;
  const strategy: BundledOperationStrategy = {
    ...tableOperations,
    ...dialectOperations,
    buildGetNode: precompiledNodeWrite.getNode,
    buildUpdateNode: precompiledNodeWrite.updateNode,
    buildDeleteNode: precompiledNodeWrite.deleteNode,
    buildHardDeleteNode: precompiledNodeWrite.hardDeleteNode,
    ...createPrecompiledReads(
      tables,
      dialect,
      compileStatement,
      NODE_ROW_LOCK_CLAUSES[dialect],
    ),
    ...createPrecompiledUniques(tables, dialect, compileStatement),
    ...createPrecompiledEdgeWrites(
      tables,
      compileStatement,
      NODE_ROW_LOCK_CLAUSES[dialect].edgeEndpoint,
    ),
    ...fulltextBuilders,
    atomicNodeProjectionFamilies: [
      ...(vectorStrategy === undefined ? [] : (["embedding"] as const)),
      ...(fulltextStrategy === undefined ? [] : (["fulltext"] as const)),
    ],
    nodeRowLockClauses: NODE_ROW_LOCK_CLAUSES[dialect],
    buildConvergeEdgeCreate: (params, endpointLock) =>
      buildConvergeEdgeCreate(tables, params, endpointLock),
    buildAtomicConvergeEdges: (params, endpointLock) =>
      buildAtomicConvergeEdges(tables, dialect, params, endpointLock),
    buildLockEdgeBatchEndpointsWithSchemaFence: (
      params,
      timestamp,
      schemaFence,
      schemaLockClause,
      endpointLock,
    ) =>
      buildLockEdgeBatchEndpointsWithSchemaFence(
        tables,
        dialect,
        params,
        timestamp,
        schemaFence,
        schemaLockClause,
        endpointLock,
      ),
    buildInsertEdgesBatchWithSchemaFence: (
      params,
      timestamp,
      schemaFence,
      schemaLockClause,
      endpointLock,
    ) =>
      buildInsertEdgesBatchWithSchemaFence(
        tables,
        dialect,
        params,
        timestamp,
        schemaFence,
        schemaLockClause,
        endpointLock,
      ),
    buildInsertEdgesBatchReturningWithSchemaFence: (
      params,
      timestamp,
      schemaFence,
      schemaLockClause,
      endpointLock,
    ) =>
      buildInsertEdgesBatchReturningWithSchemaFence(
        tables,
        dialect,
        params,
        timestamp,
        schemaFence,
        schemaLockClause,
        endpointLock,
      ),
    buildLockNodesForAtomicDeleteWithSchemaFence: (
      input,
      schemaLockClause,
      rowLock,
    ) =>
      buildLockNodesForAtomicDeleteWithSchemaFence(
        tables,
        dialect,
        input,
        schemaLockClause,
        rowLock,
      ),
    buildAtomicConvergeEdgesTombstoneRefusal: (params) =>
      buildAtomicConvergeEdgesTombstoneRefusal(tables, params),
    atomicEdgeRefusalConstraints: {
      cardinality: {
        table: getTableName(tables.edgeClaims),
        column: tables.edgeClaims.axis.name,
      },
      deleteIdentity: {
        table: getTableName(tables.edges),
        column: tables.edges.kind.name,
      },
      durableIdentity: {
        table: getTableName(tables.edges),
        column: tables.edges.createdAt.name,
      },
      endpoint: {
        table: getTableName(tables.edges),
        column: tables.edges.id.name,
      },
      mutationPostimage: {
        table: getTableName(tables.edges),
        column: tables.edges.kind.name,
      },
      tombstoneConvergence: {
        table: getTableName(tables.edges),
        column: tables.edges.updatedAt.name,
      },
    },
    buildDeleteEdgesBatch: (...args) =>
      buildDeleteEdgesBatch(tables, dialect, ...args),
    buildHardDeleteEdgesBatch: (...args) =>
      buildHardDeleteEdgesBatch(tables, dialect, ...args),
    buildHardDeleteEdgesByNode: (...args) =>
      buildHardDeleteEdgesByNode(tables, dialect, ...args),
    buildHardDeleteEdgesByNodes: (...args) =>
      buildHardDeleteEdgesByNodes(tables, dialect, ...args),
    buildAtomicEdgeDeleteBatchWithSchemaFence: (...args) =>
      buildAtomicEdgeDeleteBatchWithSchemaFence(tables, dialect, ...args),
    buildVerifiedEdgeResolvedUpdate: (...args) =>
      buildVerifiedEdgeResolvedUpdate(tables, dialect, ...args),
    buildFencedEdgeDelete: (...args) =>
      buildFencedEdgeDelete(tables, dialect, ...args),
    buildVerifiedNodeResolvedUpdate: (
      entries,
      timestamp,
      schemaFence,
      schemaLockClause,
    ) =>
      buildVerifiedNodeResolvedUpdate(
        tables,
        dialect,
        entries,
        timestamp,
        schemaFence,
        schemaLockClause,
      ),
    lockedNodeDelete: {
      buildTombstone: (input, timestamp, schemaLockClause, rowLock) =>
        buildTombstoneLockedNodes(
          tables,
          dialect,
          input,
          timestamp,
          schemaLockClause,
          rowLock,
        ),
      buildRestriction: (input, timestamp) =>
        buildNodeDeleteRestriction(tables, input, timestamp),
      buildCompletion: (input, timestamp, schemaLockClause) =>
        buildNodeDeleteCompletion(
          tables,
          dialect,
          input,
          timestamp,
          schemaLockClause,
        ),
    },
    buildAtomicEdgeResolvedUpdateBatch: (...args) =>
      buildAtomicEdgeResolvedUpdateBatch(tables, dialect, ...args),
    atomicNodeRefusalConstraints: {
      deleteRestricted: nodePropsNotNullConstraint,
      liveIdentity: nodePropsNotNullConstraint,
      mutationPostimage: {
        table: getTableName(tables.nodes),
        column: tables.nodes.createdAt.name,
      },
      projectionEvidence: {
        table: getTableName(tables.contributionMaterializations),
        column: tables.contributionMaterializations.signature.name,
      },
    },
    buildAtomicNodeDeleteBatchWithSchemaFence: (
      input,
      timestamp,
      schemaLockClause,
    ) =>
      buildAtomicNodeDeleteBatchWithSchemaFence(
        tables,
        input,
        timestamp,
        schemaLockClause,
      ),
    buildAtomicNodeResolvedUpdateBatch: (
      entries,
      timestamp,
      schemaFence,
      schemaLockClause,
    ) =>
      buildAtomicNodeResolvedUpdateBatch(
        tables,
        entries,
        timestamp,
        schemaFence,
        schemaLockClause,
      ),
    buildSchemaFenceProbe: (params, schemaLockClause) =>
      buildSchemaFenceProbe(tables, params, schemaLockClause),
    buildDeleteStaleAtomicEdgeClaims: (
      entries,
      schemaFence,
      schemaLockClause,
    ) =>
      buildDeleteStaleAtomicEdgeClaims(
        tables,
        entries,
        schemaFence,
        schemaLockClause,
      ),
    buildAcquireAtomicEdgeClaims: (
      entries,
      timestamp,
      schemaFence,
      schemaLockClause,
    ) =>
      buildAcquireAtomicEdgeClaims(
        tables,
        entries,
        timestamp,
        schemaFence,
        schemaLockClause,
      ),
    buildAssertAtomicEdgeClaimsOwned: (
      entries,
      timestamp,
      schemaFence,
      schemaLockClause,
    ) =>
      buildAssertAtomicEdgeClaimsOwned(
        tables,
        entries,
        timestamp,
        schemaFence,
        schemaLockClause,
      ),
    primaryKeyConstraints: {
      nodes: nodePrimaryKeyConstraint(tables.nodes),
      edges: edgePrimaryKeyConstraint(tables.edges),
    },
    buildUpdateNodeSet: createPrecompiledNodeSetUpdate(
      tables,
      dialect,
      compileStatement,
    ),
    buildResolvedNodeUpdateBatch(params, timestamp): SQL {
      return buildResolvedNodeUpdateBatch(
        tables,
        params,
        timestamp,
        RESOLVED_NODE_UPDATE_LOCK_CLAUSES[dialect],
      );
    },
    buildDeleteContributionMaterialization,
    buildInsertContributionMaterialization,
    buildInsertUniqueBatch(entries: readonly InsertUniqueParams[]): SQL {
      return buildInsertUniqueBatch(tables, dialect, entries);
    },
    buildAtomicNodeClaimUpsertWithSchemaFence(
      entries: readonly AtomicNodeClaimEntry<AtomicNodePostimageEntry>[],
      schemaFence: SchemaWriteFenceParams,
      schemaLockClause: SQL,
      ownerRowLock?: Readonly<{
        owners: readonly Readonly<{ kind: string; id: string }>[];
        rowLock: RowLockClause;
      }>,
    ): SQL {
      return buildAtomicNodeClaimUpsertWithSchemaFence(
        tables,
        dialect,
        entries,
        schemaFence,
        schemaLockClause,
        ownerRowLock === undefined ?
          []
        : atomicNodeOwnerRowLockGroups(ownerRowLock.owners).map(
            ({ kind, ids }) =>
              buildLockNodeIds(
                tables,
                dialect,
                schemaFence.graphId,
                kind,
                ids,
                ownerRowLock.rowLock,
              ),
          ),
      );
    },
    buildAtomicDeletedNodeClaimReleaseWithSchemaFence(
      input: Readonly<{
        graphId: string;
        kind: string;
        ids: readonly string[];
        timestamp: string;
      }>,
      schemaFence: SchemaWriteFenceParams,
      schemaLockClause: SQL,
    ): SQL {
      return buildAtomicDeletedNodeClaimReleaseWithSchemaFence(
        tables,
        input,
        schemaFence,
        schemaLockClause,
      );
    },
    buildAtomicNodeReplacementClaimReleaseWithSchemaFence(
      input: Readonly<{
        graphId: string;
        kind: string;
        ids: readonly string[];
        timestamp: string;
        ownerRowLock?: RowLockClause;
      }>,
      schemaFence: SchemaWriteFenceParams,
      schemaLockClause: SQL,
    ): SQL {
      const { ownerRowLock, ...owners } = input;
      return buildAtomicNodeReplacementClaimReleaseWithSchemaFence(
        tables,
        dialect,
        {
          ...owners,
          kept: [],
          ...(ownerRowLock === undefined ?
            {}
          : {
              ownerRowLock: buildLockNodeIds(
                tables,
                dialect,
                owners.graphId,
                owners.kind,
                owners.ids,
                ownerRowLock,
              ),
            }),
        },
        schemaFence,
        schemaLockClause,
      );
    },
    buildAtomicNodeReplacementClaimReleaseKeepingWithSchemaFence(
      input: Readonly<{
        graphId: string;
        kind: string;
        ids: readonly string[];
        timestamp: string;
        kept: readonly AtomicNodeClaimEntry<AtomicNodePostimageEntry>[];
      }>,
      schemaFence: SchemaWriteFenceParams,
      schemaLockClause: SQL,
    ): SQL {
      return buildAtomicNodeReplacementClaimReleaseWithSchemaFence(
        tables,
        dialect,
        input,
        schemaFence,
        schemaLockClause,
      );
    },
    buildHardDeleteUniquesByConcreteKind(
      params: HardDeleteUniquesByConcreteKindParams,
    ): SqlFragment {
      return buildHardDeleteUniquesByConcreteKind(
        getTableName(tables.uniques),
        params,
      );
    },
    buildLockEdgeClaims(
      entries: readonly ClaimEdgeCardinalityParams[],
      timestamp: string,
    ): SQL {
      return buildLockEdgeClaims(tables, entries, timestamp);
    },
    buildReadEdgeClaimIncumbents(
      entries: readonly ClaimEdgeCardinalityParams[],
    ): readonly SQL[] {
      return buildReadEdgeClaimIncumbents(tables, dialect, entries);
    },
    buildTakeOverEdgeClaim(
      params: ClaimEdgeCardinalityParams,
      timestamp: string,
    ): SQL {
      return buildTakeOverEdgeClaim(tables, params, timestamp);
    },
    buildTakeOverEdgeClaimGuarded(
      params: ClaimEdgeCardinalityParams,
      timestamp: string,
    ): SQL {
      return buildTakeOverEdgeClaimGuarded(tables, params, timestamp);
    },
    buildPurgeEdgeClaims(params: PurgeEdgeClaimsParams): SQL {
      return buildPurgeEdgeClaims(
        tables,
        params,
        dialect,
        CLAIM_PURGE_LOCK_CLAUSES[dialect],
      );
    },
    ...(CLAIM_PURGE_LOCKS_ROWS[dialect] ?
      {
        claimPurgeLockOrder: {
          buildReadEdgeClaimTargets: (params: PurgeEdgeClaimsParams): SQL =>
            buildReadEdgeClaimTargets(tables, params),
          buildLockEdgeClaimTargets: (
            graphId: string,
            targets: readonly Readonly<{ axis: string; key: string }>[],
          ): SQL =>
            buildLockEdgeClaimTargets(
              tables,
              graphId,
              targets,
              dialect,
              CLAIM_PURGE_LOCK_CLAUSES[dialect],
            ),
        },
      }
    : {}),
    buildContendedUniqueRowAudit(
      graphId: string,
      constraintNames: readonly string[],
    ): SQL {
      return buildContendedUniqueRowAudit(tables, graphId, constraintNames);
    },
    buildContendedEdgeRowAudit(
      graphId: string,
      ref: EdgeCardinalityAxisRef,
      edgeKinds: readonly string[],
    ): SQL {
      return buildContendedEdgeRowAudit(tables, graphId, ref, edgeKinds);
    },
    buildContendedCompositionEdgeRowAudit(
      graphId: string,
      ref: EdgeCardinalityAxisRef,
      holders: CompositionClaimScope["holders"],
      reportedEdgeKinds: readonly string[],
    ): SQL {
      return buildContendedCompositionEdgeRowAudit(
        tables,
        graphId,
        ref,
        holders,
        reportedEdgeKinds,
      );
    },
    buildDisjointOverlapAudit(
      graphId: string,
      kinds: readonly [string, string],
    ): SQL {
      return buildDisjointOverlapAudit(tables, graphId, kinds);
    },
    buildMisassignedEdgeEndpointAudit(
      graphId: string,
      edgeKind: string,
      allowedPairs: readonly (readonly [string, string])[],
    ): SQL {
      return buildMisassignedEdgeEndpointAudit(
        tables,
        graphId,
        edgeKind,
        allowedPairs,
      );
    },
    buildGetActiveSchema(graphId: string): SQL {
      return precompiledNodeWrite.getActiveSchema(graphId);
    },
    buildGetActiveSchemaVersion(graphId: string): SQL {
      return precompiledNodeWrite.getActiveSchemaVersion(graphId);
    },
    buildInsertSchema(params: InsertSchemaParams, timestamp: string): SQL {
      return buildInsertSchema(tables, params, timestamp, dialect);
    },
    buildSetActiveSchema(
      graphId: string,
      version: number,
    ): Readonly<{ activateVersion: SQL; deactivateAll: SQL }> {
      return buildSetActiveSchema(tables, graphId, version, dialect);
    },
    buildTableExists(tableName: string): SQL {
      return TABLE_EXISTS_QUERIES[dialect](tableName);
    },
    buildClearGraph(
      graphId: string,
      options?: Readonly<{ preserveContributionMaterializations?: boolean }>,
    ): readonly ClearGraphStatement[] {
      return buildClearGraph(tables, graphId, fulltextStrategy, options);
    },
  };
  return { strategy, precompiledNodeWrite };
}

/**
 * Interprets the row returned by {@link CommonOperationStrategy.buildTableExists}.
 * The probe selects a single non-null column only when the table is present, so
 * an absent row — or a row whose columns are all null — means the table does not
 * exist. Shared by `clear()` and `refreshStatistics()` so the two callers can't
 * drift on how the probe result is read.
 */
export function tableExistsFromRow(
  row: Record<string, unknown> | undefined,
): boolean {
  if (row === undefined) return false;
  return Object.values(row).some((value) => isPresent(value));
}

/**
 * Wraps a {@link CommonOperationStrategy.buildTableExists} probe in a
 * per-instance cache. A table confirmed present is cached by default for the
 * backend's lifetime, but callers may disable positive caching when the probe is
 * sensitive to session state such as PostgreSQL `search_path`. Missing tables
 * stay re-probable by default so a later focused bootstrap that creates one is
 * picked up; callers on a non-DDL path can opt into negative caching. Shared by
 * `clear()`'s ignore-missing guard and `refreshStatistics()`'s recorded ANALYZE
 * so the two cannot drift on caching or on how the probe row is read.
 *
 * `probe` runs the existence query and returns the single result row (or
 * `undefined`); the caller supplies it because the two sites execute through
 * different adapters (a single-row `execGet` vs. a row-array `execute`).
 */
export type TableExistenceCacheOptions = Readonly<{
  cacheExisting?: boolean | undefined;
  cacheMissing?: boolean | undefined;
}>;

export function createCachedTableExistence(
  probe: (tableName: string) => Promise<Record<string, unknown> | undefined>,
  options?: TableExistenceCacheOptions,
): (tableName: string) => Promise<boolean> {
  const cacheExisting = options?.cacheExisting !== false;
  const cacheMissing = options?.cacheMissing === true;
  const confirmedExisting = new Set<string>();
  const confirmedMissing = new Set<string>();
  return async function tableExists(tableName: string): Promise<boolean> {
    if (confirmedExisting.has(tableName)) return true;
    if (confirmedMissing.has(tableName)) return false;
    const exists = tableExistsFromRow(await probe(tableName));
    if (exists && cacheExisting) {
      confirmedExisting.add(tableName);
    }
    if (!exists && cacheMissing) {
      confirmedMissing.add(tableName);
    }
    return exists;
  };
}

export function createSqliteOperationStrategy(
  tables: SqliteTables,
  fulltextStrategy: FulltextStrategy | undefined,
  vectorStrategy?: VectorStrategy,
  compileNodeWriteSql?: NodeWriteSqlCompiler,
): SqliteOperationStrategy {
  const { strategy, precompiledNodeWrite } = createCommonOperationStrategy(
    tables,
    "sqlite",
    fulltextStrategy,
    vectorStrategy,
    compileNodeWriteSql,
  );
  registerNodeInsertBuilders(strategy, precompiledNodeWrite);
  return strategy;
}

function createPostgresNodeProjectionBuilders(
  tables: PostgresTables,
  dialect: SqlDialect,
  fulltextStrategy: FulltextStrategy | undefined,
  vectorStrategy: VectorStrategy | undefined,
): Pick<CommonOperationStrategy, "buildInsertNodeWithProjections"> {
  const fulltextTable = tables.fulltextTableName;
  return {
    buildInsertNodeWithProjections(params, plan, timestamp, schemaLockClause) {
      return buildInsertNodeWithProjections(
        tables,
        params,
        plan,
        timestamp,
        dialect,
        fulltextTable,
        fulltextStrategy,
        vectorStrategy,
        schemaLockClause,
      );
    },
  };
}

export function createPostgresOperationStrategy(
  tables: PostgresTables,
  fulltextStrategy: FulltextStrategy | undefined,
  vectorStrategy?: VectorStrategy,
  compileNodeWriteSql?: NodeWriteSqlCompiler,
): PostgresOperationStrategy {
  const { strategy, precompiledNodeWrite } = createCommonOperationStrategy(
    tables,
    "postgres",
    fulltextStrategy,
    vectorStrategy,
    compileNodeWriteSql,
  );
  const postgresStrategy: PostgresOperationStrategy = {
    ...strategy,
    ...createPostgresNodeProjectionBuilders(
      tables,
      "postgres",
      fulltextStrategy,
      vectorStrategy,
    ),
    buildInsertEdgeIfEndpointsLiveWithCardinalityClaim: (
      params,
      claim,
      timestamp,
      endpointLock,
    ) =>
      buildInsertEdgeIfEndpointsLiveWithCardinalityClaim(
        tables,
        params,
        claim,
        timestamp,
        endpointLock,
      ),
    buildLockSchemaVersionAndGraphWrite: (
      params,
      advisoryLockNamespace,
      fenceSql,
    ) =>
      buildLockSchemaVersionAndGraphWrite(
        tables,
        params,
        advisoryLockNamespace,
        fenceSql,
      ),
  };
  registerNodeInsertBuilders(postgresStrategy, precompiledNodeWrite);
  return postgresStrategy;
}
