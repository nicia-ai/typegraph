/**
 * Drizzle SQLite schema for TypeGraph.
 *
 * Provides table definitions that can be customized via the factory function.
 * Users import these tables into their Drizzle schema and use drizzle-kit
 * for migrations.
 *
 * @example
 * ```typescript
 * // Default table names
 * import { tables } from "@nicia-ai/typegraph/adapters/drizzle/sqlite";
 *
 * // Custom table names
 * import { createSqliteTables } from "@nicia-ai/typegraph/adapters/drizzle/sqlite";
 * const tables = createSqliteTables({
 *   nodes: "myapp_nodes",
 *   edges: "myapp_edges",
 * });
 * ```
 */
import { sql } from "drizzle-orm";
import {
  check,
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";

import {
  buildSqliteEdgeIndexBuilders,
  buildSqliteNodeIndexBuilders,
  buildSqliteSystemIndexBuilders,
} from "../../../indexes/drizzle";
import {
  assertNoSystemIndexNameCollision,
  systemIndexName,
} from "../../../indexes/system";
import { type IndexDeclaration } from "../../../indexes/types";
import {
  RECORDED_ANCHOR_RETENTION_COLUMN,
  RECORDED_ERASURE_FLOOR_COLUMN,
} from "../../recorded-storage";

/**
 * Table name configuration.
 */
export type SqliteTableNames = Readonly<{
  nodes: string;
  edges: string;
  recordedNodes: string;
  recordedEdges: string;
  recordedClock: string;
  recordedAnchors: string;
  storeOperations: string;
  revisionOrigins: string;
  revisionChanges: string;
  identityAssertions: string;
  recordedIdentityAssertions: string;
  identityClosure: string;
  identitySeparation: string;
  identityTransitions: string;
  identityTransitionRetention: string;
  uniques: string;
  edgeClaims: string;
  baseSchemaVersions: string;
  schemaVersions: string;
  graphTemplates: string;
  fulltext: string;
  indexMaterializations: string;
  contributionMaterializations: string;
  kindRemovals: string;
  reconciliationMarkers: string;
  fences: string;
}>;

// Moved to `../../table-names` (the module that owns physical table-name
// resolution for the backend layer). Re-exported here so this module's own
// callers and any external importer of `./adapters/drizzle/sqlite` see no
// change. Resolved only by `tests/migrate-vectors.test.ts` — that import is
// what keeps knip from reporting this re-export as unused.
export { LEGACY_EMBEDDINGS_TABLE_NAME } from "../../table-names";

export type CreateSqliteTablesOptions = Readonly<{
  /**
   * Additional TypeGraph indexes to include in the Drizzle schema.
   *
   * These become first-class Drizzle indexes, so drizzle-kit migrations will
   * pick them up automatically.
   */
  indexes?: readonly IndexDeclaration[] | undefined;
}>;

const DEFAULT_TABLE_NAMES: SqliteTableNames = {
  nodes: "typegraph_nodes",
  edges: "typegraph_edges",
  recordedNodes: "typegraph_recorded_nodes",
  recordedEdges: "typegraph_recorded_edges",
  recordedClock: "typegraph_recorded_clock",
  recordedAnchors: "typegraph_recorded_anchors",
  storeOperations: "typegraph_store_operations",
  revisionOrigins: "typegraph_revision_origins",
  revisionChanges: "typegraph_revision_changes",
  identityAssertions: "typegraph_identity_assertions",
  recordedIdentityAssertions: "typegraph_recorded_identity_assertions",
  identityClosure: "typegraph_identity_closure",
  identitySeparation: "typegraph_identity_separation",
  identityTransitions: "typegraph_identity_transitions",
  identityTransitionRetention: "typegraph_identity_transition_retention",
  uniques: "typegraph_node_uniques",
  edgeClaims: "typegraph_edge_claims",
  baseSchemaVersions: "typegraph_base_schema_versions",
  schemaVersions: "typegraph_schema_versions",
  graphTemplates: "typegraph_graph_templates",
  fulltext: "typegraph_node_fulltext",
  indexMaterializations: "typegraph_index_materializations",
  contributionMaterializations: "typegraph_contribution_materializations",
  kindRemovals: "typegraph_kind_removals",
  reconciliationMarkers: "typegraph_reconciliation_markers",
  fences: "typegraph_fences",
};

/**
 * Creates SQLite table definitions with customizable table names.
 * Index names are derived from table names.
 */
export function createSqliteTables(
  names: Partial<SqliteTableNames> = {},
  options: CreateSqliteTablesOptions = {},
) {
  const n: SqliteTableNames = { ...DEFAULT_TABLE_NAMES, ...names };
  const indexes = options.indexes ?? [];
  assertNoSystemIndexNameCollision(indexes, n);

  const nodes = sqliteTable(
    n.nodes,
    {
      graphId: text("graph_id").notNull(),
      kind: text("kind").notNull(),
      id: text("id").notNull(),
      props: text("props").notNull(),
      version: integer("version").notNull().default(1),
      validFrom: text("valid_from"),
      validTo: text("valid_to"),
      createdAt: text("created_at").notNull(),
      updatedAt: text("updated_at").notNull(),
      deletedAt: text("deleted_at"),
    },
    (t) => [
      primaryKey({ columns: [t.graphId, t.kind, t.id] }),
      // System indexes come from SYSTEM_INDEX_DECLARATIONS (single source
      // for both dialects + the runtime materializer).
      ...buildSqliteSystemIndexBuilders("nodes", n.nodes, t),
      ...buildSqliteNodeIndexBuilders(t, indexes),
    ],
  );

  const edges = sqliteTable(
    n.edges,
    {
      graphId: text("graph_id").notNull(),
      id: text("id").notNull(),
      kind: text("kind").notNull(),
      fromKind: text("from_kind").notNull(),
      fromId: text("from_id").notNull(),
      toKind: text("to_kind").notNull(),
      toId: text("to_id").notNull(),
      props: text("props").notNull(),
      matchIdentityName: text("match_identity_name"),
      matchIdentityKey: text("match_identity_key"),
      validFrom: text("valid_from"),
      validTo: text("valid_to"),
      createdAt: text("created_at").notNull(),
      updatedAt: text("updated_at").notNull(),
      deletedAt: text("deleted_at"),
    },
    (t) => [
      primaryKey({ columns: [t.graphId, t.id] }),
      uniqueIndex(systemIndexName(n.edges, "match_identity_uq")).on(
        t.graphId,
        t.kind,
        t.matchIdentityName,
        t.matchIdentityKey,
      ),
      check(
        systemIndexName(n.edges, "match_identity_pair_check"),
        sql`(${t.matchIdentityName} IS NULL) = (${t.matchIdentityKey} IS NULL)`,
      ),
      ...buildSqliteSystemIndexBuilders("edges", n.edges, t),
      ...buildSqliteEdgeIndexBuilders(t, indexes),
    ],
  );

  const recordedNodes = sqliteTable(
    n.recordedNodes,
    {
      historyId: text("history_id").notNull(),
      graphId: text("graph_id").notNull(),
      kind: text("kind").notNull(),
      id: text("id").notNull(),
      props: text("props").notNull(),
      version: integer("version").notNull(),
      validFrom: text("valid_from"),
      validTo: text("valid_to"),
      createdAt: text("created_at").notNull(),
      updatedAt: text("updated_at").notNull(),
      deletedAt: text("deleted_at"),
      recordedFrom: integer("recorded_from").notNull(),
      recordedTo: integer("recorded_to").notNull(),
      op: text("op").notNull(),
      schemaVersion: integer("schema_version"),
      txId: text("tx_id"),
      meta: text("meta"),
    },
    (t) => [
      primaryKey({ columns: [t.historyId] }),
      ...buildSqliteSystemIndexBuilders("recordedNodes", n.recordedNodes, t),
    ],
  );

  const recordedEdges = sqliteTable(
    n.recordedEdges,
    {
      historyId: text("history_id").notNull(),
      graphId: text("graph_id").notNull(),
      id: text("id").notNull(),
      kind: text("kind").notNull(),
      fromKind: text("from_kind").notNull(),
      fromId: text("from_id").notNull(),
      toKind: text("to_kind").notNull(),
      toId: text("to_id").notNull(),
      props: text("props").notNull(),
      validFrom: text("valid_from"),
      validTo: text("valid_to"),
      createdAt: text("created_at").notNull(),
      updatedAt: text("updated_at").notNull(),
      deletedAt: text("deleted_at"),
      recordedFrom: integer("recorded_from").notNull(),
      recordedTo: integer("recorded_to").notNull(),
      op: text("op").notNull(),
      schemaVersion: integer("schema_version"),
      txId: text("tx_id"),
      meta: text("meta"),
    },
    (t) => [
      primaryKey({ columns: [t.historyId] }),
      ...buildSqliteSystemIndexBuilders("recordedEdges", n.recordedEdges, t),
    ],
  );

  const recordedClock = sqliteTable(
    n.recordedClock,
    {
      graphId: text("graph_id").notNull(),
      revision: integer("revision").notNull(),
      recordedAt: text("recorded_at").notNull(),
      anchorRetention: text(RECORDED_ANCHOR_RETENTION_COLUMN),
      erasureFloor: text(RECORDED_ERASURE_FLOOR_COLUMN),
    },
    (t) => [primaryKey({ columns: [t.graphId] })],
  );

  const recordedAnchors = sqliteTable(
    n.recordedAnchors,
    {
      graphId: text("graph_id").notNull(),
      origin: text("origin").notNull(),
      revision: integer("revision").notNull(),
      recordedAt: text("recorded_at").notNull(),
    },
    (t) => [
      primaryKey({ columns: [t.graphId, t.origin, t.revision] }),
      index(systemIndexName(n.recordedAnchors, "time_idx")).on(
        t.graphId,
        t.origin,
        t.recordedAt,
        t.revision,
      ),
    ],
  );

  const storeOperations = sqliteTable(
    n.storeOperations,
    {
      graphId: text("graph_id").notNull(),
      origin: text("origin").notNull(),
      scope: text("scope").notNull(),
      idempotencyKey: text("idempotency_key").notNull(),
      operationDigest: text("operation_digest").notNull(),
      evidence: text("evidence").notNull(),
    },
    (t) => [
      primaryKey({ columns: [t.graphId, t.origin, t.scope, t.idempotencyKey] }),
    ],
  );

  const revisionOrigins = sqliteTable(
    n.revisionOrigins,
    {
      graphId: text("graph_id").notNull(),
      origin: text("origin").notNull(),
    },
    (t) => [primaryKey({ columns: [t.graphId] })],
  );

  const revisionChanges = sqliteTable(
    n.revisionChanges,
    {
      entryId: text("entry_id").primaryKey(),
      graphId: text("graph_id").notNull(),
      revision: integer("revision").notNull(),
      complete: integer("complete", { mode: "boolean" }).notNull(),
      entity: text("entity").notNull(),
      kind: text("kind").notNull(),
      id: text("id").notNull(),
    },
    (t) => [
      index(`${n.revisionChanges}_graph_revision_idx`).on(
        t.graphId,
        t.revision,
      ),
    ],
  );

  // The identity assertion ledger. `ended_by_kind` / `ended_by_id` record WHY
  // an assertion stopped being current: NULL for an explicit retraction,
  // populated with the deleted endpoint's `(kind, id)` when a node soft-delete
  // cascaded onto it. The CHECK holds the two invariants the writers rely on —
  // the pair is set or unset together, and a cause only ever names an ENDED
  // row's own endpoint.
  const identityAssertions = sqliteTable(
    n.identityAssertions,
    {
      graphId: text("graph_id").notNull(),
      id: text("id").notNull(),
      relation: text("rel").notNull(),
      aKind: text("a_kind").notNull(),
      aId: text("a_id").notNull(),
      bKind: text("b_kind").notNull(),
      bId: text("b_id").notNull(),
      validFrom: text("valid_from").notNull(),
      validTo: text("valid_to"),
      createdAt: text("created_at").notNull(),
      updatedAt: text("updated_at").notNull(),
      deletedAt: text("deleted_at"),
      endedByKind: text("ended_by_kind"),
      endedById: text("ended_by_id"),
    },
    (t) => [
      primaryKey({ columns: [t.graphId, t.id] }),
      index(`${n.identityAssertions}_a_idx`).on(
        t.graphId,
        t.aKind,
        t.aId,
        t.validTo,
      ),
      index(`${n.identityAssertions}_b_idx`).on(
        t.graphId,
        t.bKind,
        t.bId,
        t.validTo,
      ),
      uniqueIndex(`${n.identityAssertions}_current_pair_idx`)
        .on(t.graphId, t.relation, t.aKind, t.aId, t.bKind, t.bId)
        .where(sql`${t.validTo} IS NULL`),
      check(
        `${n.identityAssertions}_ended_by_check`,
        sql`(ended_by_kind IS NULL) = (ended_by_id IS NULL) AND (ended_by_kind IS NULL OR (valid_to IS NOT NULL AND ((ended_by_kind = a_kind AND ended_by_id = a_id) OR (ended_by_kind = b_kind AND ended_by_id = b_id))))`,
      ),
    ],
  );

  const recordedIdentityAssertions = sqliteTable(
    n.recordedIdentityAssertions,
    {
      historyId: text("history_id").notNull(),
      graphId: text("graph_id").notNull(),
      id: text("id").notNull(),
      relation: text("rel").notNull(),
      aKind: text("a_kind").notNull(),
      aId: text("a_id").notNull(),
      bKind: text("b_kind").notNull(),
      bId: text("b_id").notNull(),
      validFrom: text("valid_from").notNull(),
      validTo: text("valid_to"),
      createdAt: text("created_at").notNull(),
      updatedAt: text("updated_at").notNull(),
      deletedAt: text("deleted_at"),
      endedByKind: text("ended_by_kind"),
      endedById: text("ended_by_id"),
      recordedFrom: integer("recorded_from").notNull(),
      recordedTo: integer("recorded_to").notNull(),
      op: text("op").notNull(),
      schemaVersion: integer("schema_version"),
      txId: text("tx_id"),
      meta: text("meta"),
    },
    (t) => [
      primaryKey({ columns: [t.historyId] }),
      index(`${n.recordedIdentityAssertions}_entity_idx`).on(
        t.graphId,
        t.id,
        t.recordedFrom,
        t.recordedTo,
      ),
      index(`${n.recordedIdentityAssertions}_a_idx`).on(
        t.graphId,
        t.aKind,
        t.aId,
        t.recordedFrom,
        t.recordedTo,
      ),
      index(`${n.recordedIdentityAssertions}_b_idx`).on(
        t.graphId,
        t.bKind,
        t.bId,
        t.recordedFrom,
        t.recordedTo,
      ),
      // `recorded_from`-led lookup, same rationale as the two recorded
      // relations' `since_idx` (`../../../indexes/system.ts`): `entity_idx`/
      // `a_idx`/`b_idx` all lead with an endpoint, not `recorded_from`
      // alone, so none can serve `changesSince`'s per-revision completeness
      // scan (`store/recorded-capture/lineage.ts`) without a full table scan.
      index(systemIndexName(n.recordedIdentityAssertions, "since_idx")).on(
        t.graphId,
        t.recordedFrom,
      ),
    ],
  );

  const identityClosure = sqliteTable(
    n.identityClosure,
    {
      graphId: text("graph_id").notNull(),
      memberKind: text("member_kind").notNull(),
      memberId: text("member_id").notNull(),
      classKind: text("class_kind").notNull(),
      classId: text("class_id").notNull(),
    },
    (t) => [
      primaryKey({ columns: [t.graphId, t.memberKind, t.memberId] }),
      index(`${n.identityClosure}_class_idx`).on(
        t.graphId,
        t.classKind,
        t.classId,
      ),
    ],
  );

  // The identity separation relation: the `different` ledger lifted to whole
  // identity classes, one row per separated class pair. `class_key_low` /
  // `class_key_high` hold the persisted class-key encoding (see
  // `identity/separation.ts`), ordered by code point so the CHECK below —
  // SQLite compares TEXT with the BINARY collation, which is code-point order
  // — rejects `low = high`. Fusing two separated classes relabels both sides
  // of their shared row to one key, so the contradiction cannot commit.
  const identitySeparation = sqliteTable(
    n.identitySeparation,
    {
      graphId: text("graph_id").notNull(),
      classKeyLow: text("class_key_low").notNull(),
      classKeyHigh: text("class_key_high").notNull(),
    },
    (t) => [
      primaryKey({ columns: [t.graphId, t.classKeyLow, t.classKeyHigh] }),
      index(`${n.identitySeparation}_high_idx`).on(t.graphId, t.classKeyHigh),
      check(
        `${n.identitySeparation}_ordered_pair_check`,
        sql`class_key_low < class_key_high`,
      ),
    ],
  );

  // The identity transition log: an append-only annotation on the recorded
  // axis. Carries no membership — `class_kind`/`class_id` name the class
  // canonical AFTER the transition, `prior_class_kind`/`prior_class_id` the
  // canonical BEFORE (NULL when that class did not exist as a real row).
  // Every membership answer still comes from `historicalIdentityReconstructionCtes`.
  const identityTransitions = sqliteTable(
    n.identityTransitions,
    {
      graphId: text("graph_id").notNull(),
      transitionId: text("transition_id").notNull(),
      recordedRevision: integer("recorded_revision").notNull(),
      recordedAt: text("recorded_at").notNull(),
      validAt: text("valid_at").notNull(),
      cause: text("cause").notNull(),
      classKind: text("class_kind").notNull(),
      classId: text("class_id").notNull(),
      priorClassKind: text("prior_class_kind"),
      priorClassId: text("prior_class_id"),
      assertionIds: text("assertion_ids").notNull(),
      decision: text("decision"),
      txId: text("tx_id"),
      // NULL for a row this graph recorded itself through the live capture
      // flush; set to the restore's own wall time for a row an archival
      // restore inserted verbatim. `identityReplay` uses ONLY this marker —
      // never a revision comparison — to decide whether a row may be paired
      // with a reconstructed before/after snapshot, because a restored row's
      // `recorded_revision` is the SOURCE graph's own number and interleaves
      // arbitrarily with this graph's (see `isRestoredTransitionRow`).
      restoredAt: text("restored_at"),
    },
    (t) => [
      primaryKey({ columns: [t.graphId, t.transitionId] }),
      index(`${n.identityTransitions}_class_idx`).on(
        t.graphId,
        t.classKind,
        t.classId,
        t.recordedRevision,
      ),
      index(`${n.identityTransitions}_revision_idx`).on(
        t.graphId,
        t.recordedRevision,
      ),
      index(`${n.identityTransitions}_prior_class_idx`).on(
        t.graphId,
        t.priorClassKind,
        t.priorClassId,
        t.recordedRevision,
      ),
    ],
  );

  // One row per graph, holding two retention cuts on two axes: the
  // watermark `pruneIdentityTransitions` advances on this graph's own
  // recorded axis (`0` means nothing has been pruned), and the highest cut an
  // archival restore carried in on the raw revisions restored rows keep
  // (`NULL` means none). Each cut keeps the recorded time of the instant it
  // was made at. An absent row means neither.
  const identityTransitionRetention = sqliteTable(
    n.identityTransitionRetention,
    {
      graphId: text("graph_id").notNull(),
      prunedBeforeRevision: integer("pruned_before_revision").notNull(),
      prunedBeforeRecordedAt: text("pruned_before_recorded_at"),
      restoredPrunedBeforeRevision: integer("restored_pruned_before_revision"),
      restoredPrunedBeforeRecordedAt: text(
        "restored_pruned_before_recorded_at",
      ),
    },
    (t) => [primaryKey({ columns: [t.graphId] })],
  );

  const uniques = sqliteTable(
    n.uniques,
    {
      graphId: text("graph_id").notNull(),
      nodeKind: text("node_kind").notNull(),
      constraintName: text("constraint_name").notNull(),
      key: text("key").notNull(),
      nodeId: text("node_id").notNull(),
      concreteKind: text("concrete_kind").notNull(),
      deletedAt: text("deleted_at"),
    },
    (t) => [
      primaryKey({
        columns: [t.graphId, t.nodeKind, t.constraintName, t.key],
      }),
      index(`${n.uniques}_node_idx`).on(t.graphId, t.concreteKind, t.nodeId),
    ],
  );

  // The edge cardinality claim relation — same shape and same role as the
  // PostgreSQL table, with a text timestamp, mirroring `uniques`. See
  // `store/claims/edge-claims.ts` for why it needs no release path.
  const edgeClaims = sqliteTable(
    n.edgeClaims,
    {
      graphId: text("graph_id").notNull(),
      axis: text("axis").notNull(),
      key: text("key").notNull(),
      edgeId: text("edge_id").notNull(),
      updatedAt: text("updated_at").notNull(),
    },
    (t) => [
      primaryKey({ columns: [t.graphId, t.axis, t.key] }),
      index(`${n.edgeClaims}_edge_idx`).on(t.graphId, t.edgeId),
    ],
  );

  // The write-fence rows relation: one row per keyed exclusion a `row`
  // mechanism has ever acquired, keyed on `<namespace>:<key>` (the existing
  // advisory namespaces, verbatim). Never dropped, never row-deleted, never
  // touched by `clear()` — the same never-dropped posture as
  // `schema_versions`, `recorded_clock`. `generation` is the acquire
  // statement's own monotonically increasing counter (see
  // `resolveFenceStatements`'s `row` derivation); it is not consumed here,
  // only stored.
  const fences = sqliteTable(
    n.fences,
    {
      key: text("key").notNull(),
      generation: integer("generation").notNull(),
    },
    (t) => [primaryKey({ columns: [t.key] })],
  );

  const baseSchemaVersions = sqliteTable(
    n.baseSchemaVersions,
    {
      installation: integer("installation").notNull(),
      version: integer("version").notNull(),
      updatedAt: text("updated_at").notNull(),
    },
    (t) => [
      primaryKey({ columns: [t.installation] }),
      check(
        systemIndexName(n.baseSchemaVersions, "singleton_check"),
        sql`${t.installation} = 1`,
      ),
    ],
  );

  const schemaVersions = sqliteTable(
    n.schemaVersions,
    {
      graphId: text("graph_id").notNull(),
      version: integer("version").notNull(),
      schemaHash: text("schema_hash").notNull(),
      schemaDoc: text("schema_doc").notNull(),
      createdAt: text("created_at").notNull(),
      isActive: integer("is_active", { mode: "boolean" })
        .notNull()
        .default(false),
    },
    (t) => [
      primaryKey({ columns: [t.graphId, t.version] }),
      index(`${n.schemaVersions}_active_idx`).on(t.graphId, t.isActive),
      // Partial unique index enforcing the "at most one active version
      // per graph" invariant at the storage layer. Defense in depth
      // against buggy backend implementations or out-of-band writes.
      // Forces the deactivate-then-activate ordering used by
      // `commitSchemaVersion` and `setActiveVersion`.
      uniqueIndex(`${n.schemaVersions}_one_active_per_graph_idx`)
        .on(t.graphId)
        .where(sql`${t.isActive} = 1`),
    ],
  );

  const graphTemplates = sqliteTable(
    n.graphTemplates,
    {
      templateId: text("template_id").notNull(),
      schemaHash: text("schema_hash").notNull(),
      schemaDoc: text("schema_doc").notNull(),
      createdAt: text("created_at").notNull(),
    },
    (t) => [primaryKey({ columns: [t.templateId] })],
  );

  /**
   * Per-deployment record of which declared indexes have been
   * materialized against this database. Owned and written by
   * `store.materializeIndexes()`. Keyed on `index_name` because SQL
   * index names are physical, database-global identifiers — `graphId`
   * is provenance, not identity.
   */
  const indexMaterializations = sqliteTable(
    n.indexMaterializations,
    {
      indexName: text("index_name").notNull(),
      graphId: text("graph_id").notNull(),
      entity: text("entity").notNull(),
      kind: text("kind").notNull(),
      signature: text("signature").notNull(),
      schemaVersion: integer("schema_version").notNull(),
      materializedAt: text("materialized_at"),
      lastAttemptedAt: text("last_attempted_at").notNull(),
      lastError: text("last_error"),
    },
    (t) => [primaryKey({ columns: [t.indexName] })],
  );

  /**
   * Per-deployment record of extension kinds removed via
   * `store.removeKinds()` whose data has not yet been cleaned up by
   * `store.materializeRemovals()`. Keyed on `(graph_id, kind_name,
   * entity, schema_version)` — each remove operation is its own row.
   * `entity` separates a node and an edge that share a kind name; the
   * `schema_version` discriminator keeps a re-add-then-re-remove cycle
   * (Foo removed at v=N, re-added, then removed again at v=N+2) from
   * collapsing onto the prior row, where the COALESCE-on-failure rule
   * would preserve the earlier `removed_at` and silently skip the new
   * pending cleanup. `removed_at` is null until the data-cleanup pass
   * succeeds; the pending set is "rows where removed_at IS NULL".
   */
  const kindRemovals = sqliteTable(
    n.kindRemovals,
    {
      graphId: text("graph_id").notNull(),
      kindName: text("kind_name").notNull(),
      entity: text("entity").notNull(),
      schemaVersion: integer("schema_version").notNull(),
      removedAt: text("removed_at"),
      lastAttemptedAt: text("last_attempted_at").notNull(),
      lastError: text("last_error"),
    },
    (t) => [
      primaryKey({
        columns: [t.graphId, t.kindName, t.entity, t.schemaVersion],
      }),
    ],
  );

  /**
   * Per-deployment high-water mark for the `materializeRemovals`
   * reconciliation walk. One row per `graph_id` carrying the schema
   * version up to which the historical "did every removal land in
   * `kindRemovals`?" walk has been verified. Lets subsequent calls
   * skip already-checked transitions instead of re-walking from
   * version 1 every time.
   */
  const reconciliationMarkers = sqliteTable(
    n.reconciliationMarkers,
    {
      graphId: text("graph_id").notNull(),
      reconciledToVersion: integer("reconciled_to_version").notNull(),
    },
    (t) => [primaryKey({ columns: [t.graphId] })],
  );

  /**
   * Durable markers for strategy-owned table contributions (#129). A
   * deployment-scoped physical contribution uses the reserved deployment
   * graph id, while a graph row records logical activation. Keyed on
   * `(graph_id, logical_name, owner, table_name)`; `signature` stays out of
   * the key so same-identity drift is a loud error, not a silent
   * re-materialize.
   */
  const contributionMaterializations = sqliteTable(
    n.contributionMaterializations,
    {
      graphId: text("graph_id").notNull(),
      logicalName: text("logical_name").notNull(),
      owner: text("owner").notNull(),
      tableName: text("table_name").notNull(),
      signature: text("signature").notNull(),
      materializedAt: text("materialized_at"),
      lastAttemptedAt: text("last_attempted_at").notNull(),
      lastError: text("last_error"),
    },
    (t) => [
      primaryKey({
        columns: [t.graphId, t.logicalName, t.owner, t.tableName],
      }),
    ],
  );

  return {
    nodes,
    edges,
    recordedNodes,
    recordedEdges,
    recordedClock,
    recordedAnchors,
    storeOperations,
    revisionOrigins,
    revisionChanges,
    identityAssertions,
    recordedIdentityAssertions,
    identityClosure,
    identitySeparation,
    identityTransitions,
    identityTransitionRetention,
    uniques,
    edgeClaims,
    fences,
    baseSchemaVersions,
    schemaVersions,
    graphTemplates,
    indexMaterializations,
    contributionMaterializations,
    kindRemovals,
    reconciliationMarkers,
    /**
     * The fulltext storage is a FTS5 virtual table which Drizzle cannot
     * represent. DDL is emitted as raw SQL and operations query it via
     * `sql.raw()`.
     */
    fulltextTableName: n.fulltext,
  } as const;
}

/**
 * Default tables with standard TypeGraph table names.
 */
export const tables = createSqliteTables();

/**
 * Convenience exports for default tables.
 */
export const {
  nodes,
  edges,
  recordedNodes,
  recordedEdges,
  recordedClock,
  uniques,
  edgeClaims,
  schemaVersions,
} = tables;

/**
 * Type representing the tables object returned by createSqliteTables.
 */
export type SqliteTables = ReturnType<typeof createSqliteTables>;
