/**
 * Arguments for every member of a backend built on a caller's transaction,
 * over the fixture graph `transaction-root-admission.ts` seeds.
 *
 * The audit there invokes each member twice: inside another call's savepoint
 * unit, where it must be refused before it reads its arguments, and on its
 * own, where the statements it issues are pinned as a golden. Only the second
 * needs arguments that reach SQL, and a member whose arguments describe a row
 * or relation that does not exist still fails the same way every time, which
 * is all the golden needs.
 */
import type {
  IdentityTableNames,
  ResolvedNodeUpdateBatchParams,
} from "../../../src/backend/types";
import { sql } from "../../../src/query/sql-fragment";
import {
  asCompiledRowsSql,
  asCompiledSelectSql,
} from "../../../src/query/sql-intent";
import type { SerializedSchema } from "../../../src/schema/types";

/** What the argument builders read off the fixture graph. */
export type RootMemberFixture = Readonly<{
  graphId: string;
  schemaVersion: number;
  schemaHash: string;
  schemaDoc: SerializedSchema;
  identityTableNames: IdentityTableNames;
  /** The caller's native transaction the backend is built on. */
  nativeTransaction: unknown;
}>;

export type RootMemberArguments = (
  fixture: RootMemberFixture,
) => readonly unknown[];

const NOW = "2026-01-01T00:00:00.000Z";

function team(fixture: RootMemberFixture, id: string) {
  return {
    graphId: fixture.graphId,
    kind: "RaTeam",
    id,
    props: { name: id },
  };
}

function knows(fixture: RootMemberFixture, id: string) {
  return {
    graphId: fixture.graphId,
    id,
    kind: "raKnows",
    fromKind: "RaPerson",
    fromId: "p2",
    toKind: "RaPerson",
    toId: "p1",
    props: {},
  };
}

function fence(fixture: RootMemberFixture) {
  return { graphId: fixture.graphId, expectedVersion: fixture.schemaVersion };
}

function slot(fixture: RootMemberFixture) {
  return {
    graphId: fixture.graphId,
    nodeKind: "RaPerson",
    fieldPath: "embedding",
    dimensions: 2,
    metric: "cosine",
    indexType: "none",
  } as const;
}

function nextVersion(fixture: RootMemberFixture) {
  return {
    graphId: fixture.graphId,
    expected: { kind: "active", version: fixture.schemaVersion },
    version: fixture.schemaVersion + 1,
    schemaHash: fixture.schemaHash,
    schemaDoc: fixture.schemaDoc,
  } as const;
}

function memberOfClaim(fixture: RootMemberFixture) {
  return {
    graphId: fixture.graphId,
    direction: "source",
    cardinality: "one",
    edgeKind: "raMemberOf",
    edgeId: "m-new",
    fromKind: "RaPerson",
    fromId: "p2",
    toKind: "RaTeam",
    toId: "t1",
  } as const;
}

function unique(fixture: RootMemberFixture, key: string) {
  return {
    graphId: fixture.graphId,
    nodeKind: "RaPerson",
    constraintName: "ra_person_email",
    key,
    nodeId: "p1",
    concreteKind: "RaPerson",
  };
}

function candidateTeams() {
  return asCompiledSelectSql(sql`SELECT 't1' AS id`);
}

function nothing(): Promise<void> {
  return Promise.resolve();
}

/** Arguments for every callable member, keyed by the member's path. */
export const ROOT_MEMBER_ARGUMENTS: Readonly<
  Record<string, RootMemberArguments>
> = {
  transaction: () => [nothing],
  transactionWithNative: () => [nothing],
  adoptTransaction: (f) => [f.nativeTransaction],
  schemaWriteTransaction: (f) => [f.graphId, nothing],
  adoptSchemaWriteTransaction: (f) => [
    f.nativeTransaction,
    f.graphId,
    { waitBudgetMs: 1000 },
  ],
  getNode: (f) => [f.graphId, "RaPerson", "p1"],
  getNodes: (f) => [f.graphId, "RaPerson", ["p1", "p2"]],
  lockNodes: (f) => [f.graphId, "RaPerson", ["p1"], "edgeEndpoint"],
  findNodesByKind: (f) => [{ graphId: f.graphId, kind: "RaPerson" }],
  findNodesAcrossKinds: (f) => [
    { graphId: f.graphId, kinds: ["RaPerson", "RaTeam"], limit: 10 },
  ],
  countNodesByKind: (f) => [{ graphId: f.graphId, kind: "RaPerson" }],
  getEdge: (f) => [f.graphId, "k1"],
  getEdges: (f) => [f.graphId, ["k1", "m1"]],
  lockEdges: (f) => [f.graphId, ["k1", "m1"]],
  countEdgesAtEndpoint: (f) => [
    {
      graphId: f.graphId,
      edgeKind: "raKnows",
      endpoint: "from",
      endpointKind: "RaPerson",
      endpointId: "p1",
    },
  ],
  countEdgesByKind: (f) => [{ graphId: f.graphId, kind: "raKnows" }],
  edgeExistsBetween: (f) => [
    {
      graphId: f.graphId,
      edgeKind: "raKnows",
      fromKind: "RaPerson",
      fromId: "p1",
      toKind: "RaPerson",
      toId: "p2",
    },
  ],
  findEdgesConnectedTo: (f) => [
    { graphId: f.graphId, nodeKind: "RaPerson", nodeId: "p1" },
  ],
  findEdgesConnectedToNodes: (f) => [
    { graphId: f.graphId, nodeKind: "RaPerson", nodeIds: ["p1"] },
  ],
  findEdgesByKind: (f) => [{ graphId: f.graphId, kind: "raKnows" }],
  findActiveEdgesBySourceV1: (f) => [
    {
      graphId: f.graphId,
      edgeKind: "raKnows",
      fromKind: "RaPerson",
      fromId: "p1",
    },
  ],
  findEdgesByMatchIdentity: (f) => [
    {
      graphId: f.graphId,
      identities: [{ kind: "raKnows", name: "match", key: "k" }],
    },
  ],
  findEdgesAcrossKinds: (f) => [
    { graphId: f.graphId, kinds: ["raKnows", "raMemberOf"], limit: 10 },
  ],
  findEdgesByEndpointSet: (f) => [
    {
      graphId: f.graphId,
      kind: "raKnows",
      side: "from",
      endpointKind: "RaPerson",
      endpointIds: ["p1"],
    },
  ],
  findEdgesByHeterogeneousEndpointSet: (f) => [
    {
      graphId: f.graphId,
      edgeKinds: ["raKnows"],
      side: "from",
      endpoints: [{ kind: "RaPerson", id: "p1" }],
    },
  ],
  checkUnique: (f) => [
    {
      graphId: f.graphId,
      nodeKind: "RaPerson",
      constraintName: "ra_person_email",
      key: "p1@example.test",
    },
  ],
  checkUniqueBatch: (f) => [
    {
      graphId: f.graphId,
      nodeKind: "RaPerson",
      constraintName: "ra_person_email",
      keys: ["p1@example.test"],
    },
  ],
  findUniqueHolders: (f) => [
    {
      graphId: f.graphId,
      nodeKinds: ["RaPerson"],
      constraintName: "ra_person_email",
      keys: ["p1@example.test"],
      includeDeleted: false,
    },
  ],
  vectorSearch: (f) => [{ ...slot(f), queryEmbedding: [0.1, 0.2], limit: 1 }],
  fulltextSearch: (f) => [
    { graphId: f.graphId, nodeKind: "RaPerson", query: "p1", limit: 1 },
  ],
  hybridSearch: (f) => [
    {
      graphId: f.graphId,
      nodeKind: "RaPerson",
      limit: 1,
      vector: { ...slot(f), queryEmbedding: [0.1, 0.2], limit: 1 },
      fulltext: { query: "p1", limit: 1 },
    },
  ],
  getActiveSchema: (f) => [f.graphId],
  getSchemaVersion: (f) => [f.graphId, f.schemaVersion],
  getIndexMaterialization: () => ["ra_index"],
  getIndexMaterializations: () => [["ra_index"]],
  getContributionMaterialization: (f) => [
    {
      graphId: f.graphId,
      logicalName: "fulltext",
      owner: "fulltext",
      tableName: "ra_fulltext",
    },
  ],
  getReconciliationMarker: (f) => [f.graphId],
  getAllKindRemovals: (f) => [f.graphId],
  getPendingKindRemovals: (f) => [f.graphId],
  probeContributions: (f) => [f.graphId, []],
  verifyContributions: (f) => [f.graphId, []],
  readConstraintFenceViolations: (f) => [
    {
      graphId: f.graphId,
      uniqueConstraintNames: ["ra_person_email"],
      disjointKindPairs: [],
      edgeCardinalities: [],
    },
  ],
  revisionChangesJournalReady: () => [],
  insertNode: (f) => [team(f, "t-new")],
  insertNodeIfAbsent: (f) => [team(f, "t-new")],
  insertNodeIfAbsentWithSchemaFence: (f) => [team(f, "t-new"), fence(f)],
  insertNodeWithSchemaFence: (f) => [team(f, "t-new"), fence(f)],
  insertNodeNoReturn: (f) => [team(f, "t-new")],
  insertNodesBatch: (f) => [[team(f, "t-new")]],
  insertNodesBatchReturning: (f) => [[team(f, "t-new")]],
  updateNode: (f) => [
    { graphId: f.graphId, kind: "RaTeam", id: "t1", props: { name: "t1b" } },
  ],
  upsertHeterogeneousNodes: (f) => [
    {
      entries: [
        {
          kind: "RaTeam",
          id: "t-upsert",
          props: { name: "t-upsert" },
          updateProps: { name: "t-upsert" },
        },
      ],
      schemaFence: fence(f),
    },
  ],
  updateResolvedNodesBatch: (f) => [
    {
      entries: [
        {
          graphId: f.graphId,
          kind: "RaTeam",
          id: "t1",
          props: { name: "t1b" },
          expectedVersion: 1,
          expectedProps: JSON.stringify(team(f, "t1").props),
        },
      ],
    } satisfies ResolvedNodeUpdateBatchParams,
  ],
  compareAndSetNode: (f) => [
    {
      operation: "compareAndSet",
      graphId: f.graphId,
      kind: "RaTeam",
      patch: { name: "t1b" },
      candidateIds: candidateTeams(),
      candidateIdColumn: "id",
      expected: {},
    },
  ],
  updateNodeSet: (f) => [
    {
      operation: "updateWhere",
      graphId: f.graphId,
      kind: "RaTeam",
      patch: { name: "t1b" },
      candidateIds: candidateTeams(),
      candidateIdColumn: "id",
    },
  ],
  deleteNode: (f) => [{ graphId: f.graphId, kind: "RaTeam", id: "t2" }],
  hardDeleteNode: (f) => [{ graphId: f.graphId, kind: "RaTeam", id: "t2" }],
  hardDeleteNodesBatch: (f) => [
    { graphId: f.graphId, kind: "RaTeam", ids: ["t2"] },
  ],
  insertEdge: (f) => [knows(f, "k-new")],
  insertEdgeNoReturn: (f) => [knows(f, "k-new")],
  insertEdgesBatch: (f) => [[knows(f, "k-new")]],
  insertEdgesBatchReturning: (f) => [[knows(f, "k-new")]],
  insertEdgesDurableBatchReturning: (f) => [[knows(f, "k-new")]],
  updateEdge: (f) => [{ graphId: f.graphId, id: "k1", props: {} }],
  deleteEdge: (f) => [{ graphId: f.graphId, id: "k1" }],
  updateEdgePropsBatch: (f) => [
    {
      graphId: f.graphId,
      kind: "raKnows",
      entries: [{ id: "k1", props: {} }],
    },
  ],
  deleteEdgesBatch: (f) => [{ graphId: f.graphId, ids: ["k1"] }],
  hardDeleteEdge: (f) => [{ graphId: f.graphId, id: "k1" }],
  hardDeleteEdgesBatch: (f) => [{ graphId: f.graphId, ids: ["k1"] }],
  insertUnique: (f) => [unique(f, "new@example.test")],
  insertUniqueBatch: (f) => [[unique(f, "new@example.test")]],
  deleteUnique: (f) => [unique(f, "p1@example.test")],
  releaseUniquesByOwner: (f) => [
    {
      graphId: f.graphId,
      concreteKind: "RaPerson",
      nodeId: "p1",
      constraintNames: ["ra_person_email"],
      keep: [],
    },
  ],
  hardDeleteUniquesByNodeIds: (f) => [
    { graphId: f.graphId, concreteKind: "RaPerson", nodeIds: ["p1"] },
  ],
  hardDeleteUniquesByConstraints: (f) => [
    {
      graphId: f.graphId,
      concreteKind: "RaPerson",
      nodeIds: ["p1"],
      constraintNames: ["ra_person_email"],
    },
  ],
  hardDeleteUniquesByConcreteKind: (f) => [
    { graphId: f.graphId, concreteKind: "RaPerson" },
  ],
  claimEdgeCardinality: (f) => [memberOfClaim(f)],
  claimEdgeCardinalityGuarded: (f) => [memberOfClaim(f)],
  claimEdgeCardinalityBatch: (f) => [[memberOfClaim(f)]],
  purgeEdgeClaims: (f) => [{ graphId: f.graphId, edgeIds: ["m1"] }],
  upsertEmbedding: (f) => [{ ...slot(f), nodeId: "p1", embedding: [0.1, 0.2] }],
  upsertEmbeddingBatch: (f) => [
    { ...slot(f), rows: [{ nodeId: "p1", embedding: [0.1, 0.2] }] },
  ],
  deleteEmbedding: (f) => [{ ...slot(f), nodeId: "p1" }],
  deleteEmbeddingBatch: (f) => [{ ...slot(f), nodeIds: ["p1"] }],
  upsertFulltext: (f) => [
    {
      graphId: f.graphId,
      nodeKind: "RaPerson",
      nodeId: "p1",
      content: "p1",
      language: "english",
    },
  ],
  upsertFulltextBatch: (f) => [
    {
      graphId: f.graphId,
      nodeKind: "RaPerson",
      rows: [{ nodeId: "p1", content: "p1", language: "english" }],
    },
  ],
  deleteFulltext: (f) => [
    { graphId: f.graphId, nodeKind: "RaPerson", nodeId: "p1" },
  ],
  deleteFulltextBatch: (f) => [
    { graphId: f.graphId, nodeKind: "RaPerson", nodeIds: ["p1"] },
  ],
  recordIndexMaterialization: (f) => [
    {
      indexName: "ra_index",
      graphId: f.graphId,
      entity: "node",
      kind: "RaPerson",
      signature: "signature",
      schemaVersion: f.schemaVersion,
      attemptedAt: NOW,
      materializedAt: NOW,
      error: undefined,
    },
  ],
  claimIndexMaterialization: (f) => [
    {
      indexName: "ra_index",
      graphId: f.graphId,
      entity: "node",
      kind: "RaPerson",
      signature: "signature",
      schemaVersion: f.schemaVersion,
      token: "token",
      leaseMs: 60_000,
    },
  ],
  releaseIndexMaterializationClaim: () => [
    { indexName: "ra_index", token: "token" },
  ],
  recordContributionMaterialization: (f) => [
    {
      graphId: f.graphId,
      logicalName: "fulltext",
      owner: "fulltext",
      tableName: "ra_fulltext",
      signature: "signature",
      attemptedAt: NOW,
      materializedAt: NOW,
      error: undefined,
    },
  ],
  rebuildContribution: (f) => [
    f.graphId,
    "fulltext",
    () => Promise.resolve({ processed: 0, repopulated: 0, skipped: 0 }),
  ],
  repairContributions: (f) => [f.graphId, []],
  recordKindRemoval: (f) => [
    {
      graphId: f.graphId,
      kindName: "RaTeam",
      entity: "node",
      schemaVersion: f.schemaVersion,
      attemptedAt: NOW,
      removedAt: undefined,
      error: undefined,
    },
  ],
  setReconciliationMarker: (f) => [f.graphId, f.schemaVersion],
  refreshStatistics: () => [],
  commitSchemaVersion: (f) => [nextVersion(f)],
  commitSchemaVersionIfKindsEmpty: (f) => [
    nextVersion(f),
    [{ entity: "node", kind: "RaTeam", rows: "all" }],
  ],
  commitSchemaVersionWithPreflight: (f) => [nextVersion(f), nothing],
  instantiateGraphTemplate: (f) => [
    {
      templateId: "ra_template",
      templateSchemaHash: f.schemaHash,
      graphId: `${f.graphId}_instance`,
      schemaHash: f.schemaHash,
    },
  ],
  registerGraphTemplate: (f) => [
    {
      templateId: "ra_template",
      schemaHash: f.schemaHash,
      schemaDoc: f.schemaDoc,
    },
  ],
  setActiveVersion: (f) => [
    {
      graphId: f.graphId,
      expected: { kind: "active", version: f.schemaVersion },
      version: f.schemaVersion,
    },
  ],
  setActiveVersionWithPreflight: (f) => [
    {
      graphId: f.graphId,
      expected: { kind: "active", version: f.schemaVersion },
      version: f.schemaVersion,
    },
    nothing,
  ],
  lockSchemaVersionForWrite: (f) => [fence(f)],
  lockSchemaVersionAndGraphWrite: (f) => [{ ...fence(f), fenceRow: "leave" }],
  adoptBaseSchema: () => [],
  assertBaseSchemaCurrent: () => [],
  bootstrapTables: () => [],
  ensureExtension: () => ["pg_trgm"],
  ensureTrigramExtension: () => [],
  ensureFulltextTable: (f) => [f.graphId],
  ensureIdentityTables: (f) => [
    f.identityTableNames,
    { provisionMissing: true },
  ],
  ensureIndexMaterializationsTable: () => [],
  ensureContributionMaterializationsTable: () => [],
  ensureKindRemovalsTable: () => [],
  ensureReconciliationMarkersTable: () => [],
  ensureRevisionOriginsTable: () => [],
  ensureRevisionChangesJournal: () => [],
  ensureEdgeMatchIdentityStorage: () => [],
  ensureRuntimeContributions: (f) => [f.graphId],
  ensureVectorSlotContribution: (f) => [slot(f)],
  ensureVectorSlotContributions: (f) => [[slot(f)]],
  deleteVectorSlotContribution: (f) => [slot(f)],
  deleteSchemaVectorSlotContribution: (f) => [slot(f)],
  createVectorIndex: (f) => [{ ...slot(f), indexType: "hnsw" }],
  dropVectorIndex: (f) => [
    { graphId: f.graphId, nodeKind: "RaPerson", fieldPath: "embedding" },
  ],
  executeDdl: () => ["CREATE TABLE ra_probe (x INTEGER)"],
  executeSchemaDdl: () => ["CREATE TABLE ra_schema_probe (x INTEGER)"],
  assertRuntimeContributionsInitialized: (f) => [f.graphId],
  assertVectorSlotInitialized: (f) => [slot(f)],
  assertVectorSlotsInitialized: (f) => [[slot(f)]],
  tableExists: () => ["ra_probe"],
  execute: () => [asCompiledRowsSql(sql`SELECT 1 AS one`)],
  executeStatement: () => [sql`SELECT 1 AS one`],
  executeTemporaryStatement: () => [
    sql`CREATE TEMPORARY TABLE IF NOT EXISTS ra_temporary (x INTEGER)`,
  ],
  clearGraph: (f) => [f.graphId],
  clearGraphPreservingContributionMaterializations: (f) => [f.graphId],
  "catalog.tableExists": () => ["ra_probe"],
  "catalog.tablesExist": () => [["ra_probe"]],
  "catalog.indexStates": () => [["ra_probe_index"]],
  "catalog.dropInvalidIndex": () => ["ra_probe_index"],
  "catalog.columnTypes": () => ["ra_probe"],
  "catalog.ensureIndexStatistics": () => [],
  "commands.execute": (f) => [
    {
      kind: "node.create",
      plan: {
        entity: "node",
        params: team(f, "t-command"),
        idGenerated: false,
        mode: { kind: "ordinary" },
        claims: [],
        projections: [],
      },
    },
    { session: "transaction", coordination: "none" },
  ],
};
