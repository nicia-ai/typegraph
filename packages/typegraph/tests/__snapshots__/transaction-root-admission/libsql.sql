### adoptTransaction: fulfilled
### transaction: fulfilled
savepoint sp0
release savepoint sp0
### transactionWithNative: fulfilled
savepoint sp0
release savepoint sp0
### schemaWriteTransaction: fulfilled
savepoint sp0
release savepoint sp0
### getNode: fulfilled
SELECT * FROM "tra_nodes" WHERE "tra_nodes"."graph_id" = ? AND "tra_nodes"."kind" = ? AND "tra_nodes"."id" = ?
### getNodes: fulfilled
SELECT * FROM "tra_nodes" WHERE "tra_nodes"."graph_id" = ? AND "tra_nodes"."kind" = ? AND "tra_nodes"."id" IN (?, ?)
### lockNodes: fulfilled
SELECT * FROM "tra_nodes" WHERE "tra_nodes"."graph_id" = ? AND "tra_nodes"."kind" = ? AND "tra_nodes"."id" IN (?) ORDER BY "id"
### findNodesByKind: fulfilled
SELECT * FROM "tra_nodes" WHERE "tra_nodes"."graph_id" = ? AND "tra_nodes"."kind" = ? AND "tra_nodes"."deleted_at" IS NULL ORDER BY "tra_nodes"."created_at" DESC, "tra_nodes"."id" DESC
### findNodesAcrossKinds: fulfilled
SELECT * FROM "tra_nodes" WHERE "tra_nodes"."graph_id" = ? AND "tra_nodes"."kind" IN (?, ?) AND "tra_nodes"."deleted_at" IS NULL ORDER BY "tra_nodes"."kind" ASC, "tra_nodes"."id" ASC LIMIT ?
### countNodesByKind: fulfilled
SELECT COUNT(*) as count FROM "tra_nodes" WHERE "tra_nodes"."graph_id" = ? AND "tra_nodes"."kind" = ? AND "tra_nodes"."deleted_at" IS NULL
### getEdge: fulfilled
SELECT * FROM "tra_edges" WHERE "tra_edges"."graph_id" = ? AND "tra_edges"."id" = ?
### getEdges: fulfilled
SELECT * FROM "tra_edges" WHERE "tra_edges"."graph_id" = ? AND "tra_edges"."id" IN (?, ?)
### countEdgesAtEndpoint: fulfilled
SELECT COUNT(*) as count FROM "tra_edges" WHERE "tra_edges"."graph_id" = ? AND "tra_edges"."kind" = ? AND "tra_edges"."from_kind" = ? AND "tra_edges"."from_id" = ? AND "tra_edges"."deleted_at" IS NULL
### countEdgesByKind: fulfilled
SELECT COUNT(*) as count FROM "tra_edges" WHERE "tra_edges"."graph_id" = ? AND "tra_edges"."kind" = ? AND "tra_edges"."deleted_at" IS NULL
### edgeExistsBetween: fulfilled
SELECT 1 FROM "tra_edges" WHERE "tra_edges"."graph_id" = ? AND "tra_edges"."kind" = ? AND "tra_edges"."from_kind" = ? AND "tra_edges"."from_id" = ? AND "tra_edges"."to_kind" = ? AND "tra_edges"."to_id" = ? AND "tra_edges"."deleted_at" IS NULL LIMIT 1
### findEdgesConnectedTo: fulfilled
SELECT * FROM "tra_edges" WHERE "tra_edges"."graph_id" = ? AND "tra_edges"."deleted_at" IS NULL AND "tra_edges"."from_kind" = ? AND "tra_edges"."from_id" = ? UNION ALL SELECT * FROM "tra_edges" WHERE "tra_edges"."graph_id" = ? AND "tra_edges"."deleted_at" IS NULL AND "tra_edges"."to_kind" = ? AND "tra_edges"."to_id" = ? AND NOT ( "tra_edges"."from_kind" = ? AND "tra_edges"."from_id" = ? )
### findEdgesConnectedToNodes: fulfilled
SELECT * FROM "tra_edges" WHERE "tra_edges"."graph_id" = ? AND ( ("tra_edges"."from_kind" = ? AND "tra_edges"."from_id" IN (?)) OR ("tra_edges"."to_kind" = ? AND "tra_edges"."to_id" IN (?)) ) AND "tra_edges"."deleted_at" IS NULL
### findEdgesByKind: fulfilled
SELECT * FROM "tra_edges" WHERE "tra_edges"."graph_id" = ? AND "tra_edges"."kind" = ? AND "tra_edges"."deleted_at" IS NULL ORDER BY "tra_edges"."created_at" DESC, "tra_edges"."id" DESC
### findActiveEdgesBySourceV1: fulfilled
SELECT * FROM "tra_edges" WHERE "tra_edges"."graph_id" = ? AND "tra_edges"."kind" = ? AND "tra_edges"."from_kind" = ? AND "tra_edges"."from_id" = ? AND "tra_edges"."deleted_at" IS NULL AND "tra_edges"."valid_to" IS NULL ORDER BY "tra_edges"."id" ASC
### findEdgesByMatchIdentity: fulfilled
SELECT * FROM "tra_edges" WHERE "tra_edges"."graph_id" = ? AND ( ( "tra_edges"."kind" = ? AND "tra_edges"."match_identity_name" = ? AND "tra_edges"."match_identity_key" = ? ) ) ORDER BY "tra_edges"."id" ASC
### findEdgesAcrossKinds: fulfilled
SELECT * FROM "tra_edges" WHERE "tra_edges"."graph_id" = ? AND "tra_edges"."kind" IN (?, ?) AND "tra_edges"."deleted_at" IS NULL ORDER BY "tra_edges"."kind" ASC, "tra_edges"."id" ASC LIMIT ?
### findEdgesByEndpointSet: fulfilled
SELECT * FROM "tra_edges" WHERE "tra_edges"."graph_id" = ? AND "tra_edges"."kind" = ? AND "tra_edges"."deleted_at" IS NULL AND "tra_edges"."from_kind" = ? AND "tra_edges"."from_id" IN (?) ORDER BY "tra_edges"."created_at" DESC, "tra_edges"."id" DESC
### findEdgesByHeterogeneousEndpointSet: fulfilled
WITH requested_endpoints(endpoint_kind, endpoint_id, opposite_kind, opposite_id) AS ( VALUES (?, ?, NULL, NULL) ) SELECT "tra_edges".* FROM "tra_edges" INNER JOIN requested_endpoints ON "tra_edges"."from_kind" = requested_endpoints."endpoint_kind" AND "tra_edges"."from_id" = requested_endpoints."endpoint_id" WHERE "tra_edges"."graph_id" = ? AND "tra_edges"."kind" IN (?) AND "tra_edges"."deleted_at" IS NULL ORDER BY "tra_edges"."created_at" DESC, "tra_edges"."id" DESC
### checkUnique: fulfilled
SELECT * FROM "tra_uniques" WHERE "tra_uniques"."graph_id" = ? AND "tra_uniques"."node_kind" = ? AND "tra_uniques"."constraint_name" = ? AND "tra_uniques"."key" = ? AND "tra_uniques"."deleted_at" IS NULL
### checkUniqueBatch: fulfilled
SELECT * FROM "tra_uniques" WHERE "tra_uniques"."graph_id" = ? AND "tra_uniques"."node_kind" = ? AND "tra_uniques"."constraint_name" = ? AND "tra_uniques"."key" IN (?) AND "tra_uniques"."deleted_at" IS NULL
### findUniqueHolders: fulfilled
SELECT "tra_uniques"."node_kind" AS "claim_node_kind", "tra_uniques"."key" AS "claim_key", "tra_uniques"."node_id" AS "claim_node_id", "tra_uniques"."concrete_kind" AS "claim_concrete_kind", "tra_uniques"."deleted_at" AS "claim_deleted_at", "tra_nodes".* FROM "tra_uniques" LEFT JOIN "tra_nodes" ON "tra_nodes"."graph_id" = "tra_uniques"."graph_id" AND "tra_nodes"."kind" = "tra_uniques"."concrete_kind" AND "tra_nodes"."id" = "tra_uniques"."node_id" WHERE "tra_uniques"."graph_id" = ? AND "tra_uniques"."node_kind" IN (?) AND "tra_uniques"."constraint_name" = ? AND "tra_uniques"."key" IN (?) AND "tra_uniques"."deleted_at" IS NULL
### fulltextSearch: fulfilled
select "graph_id", "logical_name", "owner", "table_name", "signature", "materialized_at", "last_attempted_at", "last_error" from "tra_contribution_materializations" where "tra_contribution_materializations"."graph_id" = ?
select "graph_id", "logical_name", "owner", "table_name", "signature", "materialized_at", "last_attempted_at", "last_error" from "tra_contribution_materializations" where "tra_contribution_materializations"."graph_id" = ?
SELECT "node_id" AS node_id, -bm25("tra_fulltext") AS score, NULL AS snippet FROM "tra_fulltext" WHERE "tra_fulltext" MATCH ? AND "graph_id" = ? AND "node_kind" = ? AND "node_id" IN (SELECT "tra_nodes"."id" AS node_id FROM "tra_nodes" WHERE "tra_nodes"."graph_id" = ? AND "tra_nodes"."kind" = ? AND "tra_nodes"."deleted_at" IS NULL AND ("tra_nodes"."valid_from" IS NULL OR "tra_nodes"."valid_from" <= ?) AND ("tra_nodes"."valid_to" IS NULL OR "tra_nodes"."valid_to" > ?)) ORDER BY -bm25("tra_fulltext") DESC, "node_id" ASC LIMIT ?
### getActiveSchema: fulfilled
SELECT * FROM "tra_schema_versions" WHERE "tra_schema_versions"."graph_id" = ? AND "tra_schema_versions"."is_active" = 1
### getSchemaVersion: fulfilled
SELECT * FROM "tra_schema_versions" WHERE "tra_schema_versions"."graph_id" = ? AND "tra_schema_versions"."version" = ?
### getIndexMaterialization: fulfilled
select "index_name", "graph_id", "entity", "kind", "signature", "schema_version", "materialized_at", "last_attempted_at", "last_error" from "tra_index_materializations" where "tra_index_materializations"."index_name" = ?
### getIndexMaterializations: fulfilled
select "index_name", "graph_id", "entity", "kind", "signature", "schema_version", "materialized_at", "last_attempted_at", "last_error" from "tra_index_materializations" where "tra_index_materializations"."index_name" in (?)
### getContributionMaterialization: fulfilled
select "graph_id", "logical_name", "owner", "table_name", "signature", "materialized_at", "last_attempted_at", "last_error" from "tra_contribution_materializations" where ("tra_contribution_materializations"."graph_id" = ? and "tra_contribution_materializations"."logical_name" = ? and "tra_contribution_materializations"."owner" = ? and "tra_contribution_materializations"."table_name" = ?)
### getReconciliationMarker: fulfilled
select "graph_id", "reconciled_to_version" from "tra_reconciliation_markers" where "tra_reconciliation_markers"."graph_id" = ?
### getAllKindRemovals: fulfilled
select "graph_id", "kind_name", "entity", "schema_version", "removed_at", "last_attempted_at", "last_error" from "tra_kind_removals" where "tra_kind_removals"."graph_id" = ?
### getPendingKindRemovals: fulfilled
select "graph_id", "kind_name", "entity", "schema_version", "removed_at", "last_attempted_at", "last_error" from "tra_kind_removals" where ("tra_kind_removals"."graph_id" = ? and "tra_kind_removals"."removed_at" is null)
### probeContributions: fulfilled
select "graph_id", "logical_name", "owner", "table_name", "signature", "materialized_at", "last_attempted_at", "last_error" from "tra_contribution_materializations" where "tra_contribution_materializations"."graph_id" = ?
select "graph_id", "logical_name", "owner", "table_name", "signature", "materialized_at", "last_attempted_at", "last_error" from "tra_contribution_materializations" where "tra_contribution_materializations"."graph_id" = ?
SELECT name AS table_name FROM sqlite_master WHERE type IN ('table', 'view') AND name = ?
### verifyContributions: fulfilled
select "graph_id", "logical_name", "owner", "table_name", "signature", "materialized_at", "last_attempted_at", "last_error" from "tra_contribution_materializations" where "tra_contribution_materializations"."graph_id" = ?
select "graph_id", "logical_name", "owner", "table_name", "signature", "materialized_at", "last_attempted_at", "last_error" from "tra_contribution_materializations" where "tra_contribution_materializations"."graph_id" = ?
SELECT name AS table_name FROM sqlite_master WHERE type IN ('table', 'view') AND name = ?
### readConstraintFenceViolations: fulfilled
SELECT "node_kind" as node_kind, "constraint_name" as constraint_name, "key" as key, "concrete_kind" as concrete_kind, "node_id" as node_id FROM "tra_uniques" WHERE "tra_uniques"."graph_id" = ? AND "tra_uniques"."constraint_name" IN (?) AND "tra_uniques"."deleted_at" IS NULL AND EXISTS ( SELECT 1 FROM "tra_uniques" AS "peer" WHERE "peer"."graph_id" = "tra_uniques"."graph_id" AND "peer"."constraint_name" = "tra_uniques"."constraint_name" AND "peer"."key" = "tra_uniques"."key" AND "peer"."deleted_at" IS NULL AND "peer"."node_kind" <> "tra_uniques"."node_kind" )
### revisionChangesJournalReady: fulfilled
SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name IN (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
### catalog.tableExists: fulfilled
SELECT name AS table_name FROM sqlite_master WHERE type IN ('table', 'view') AND name = ?
### catalog.tablesExist: fulfilled
SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (?)
### catalog.indexStates: fulfilled
SELECT name FROM sqlite_master WHERE type = 'index' AND name IN (?)
### catalog.columnTypes: fulfilled
PRAGMA table_info("ra_probe")
### catalog.dropInvalidIndex: fulfilled
### catalog.ensureIndexStatistics: fulfilled
SELECT name FROM sqlite_schema WHERE type = 'table' AND name IN ('tra_nodes', 'tra_edges', 'tra_recorded_nodes', 'tra_recorded_edges') AND name NOT IN (SELECT tbl FROM sqlite_stat1)
### execute: fulfilled
SELECT 1 AS one
### executeStatement: fulfilled
SELECT 1 AS one
### executeTemporaryStatement: fulfilled
CREATE TEMPORARY TABLE IF NOT EXISTS ra_temporary (x INTEGER)
### insertNode: fulfilled
INSERT INTO "tra_nodes" ("graph_id", "kind", "id", "props", "version", "valid_from", "valid_to", "created_at", "updated_at") VALUES ( ?, ?, ?, ?, 1, ?, NULL, ?, ? ) RETURNING *
### insertNodeIfAbsent: fulfilled
INSERT INTO "tra_nodes" ("graph_id", "kind", "id", "props", "version", "valid_from", "valid_to", "created_at", "updated_at") VALUES ( ?, ?, ?, ?, 1, ?, NULL, ?, ? ) ON CONFLICT ("graph_id", "kind", "id") DO NOTHING RETURNING *
### insertNodeIfAbsentWithSchemaFence: fulfilled
INSERT INTO "tra_nodes" ("graph_id", "kind", "id", "props", "version", "valid_from", "valid_to", "created_at", "updated_at") SELECT ?, ?, ?, ?, 1, ?, NULL, ?, ? FROM ( SELECT "tra_schema_versions"."version" FROM "tra_schema_versions" WHERE "tra_schema_versions"."graph_id" = ? AND "tra_schema_versions"."version" = ? AND "tra_schema_versions"."is_active" = TRUE ) AS "schema_fence" WHERE TRUE ON CONFLICT ("graph_id", "kind", "id") DO NOTHING RETURNING *
### insertNodeWithSchemaFence: fulfilled
INSERT INTO "tra_nodes" ("graph_id", "kind", "id", "props", "version", "valid_from", "valid_to", "created_at", "updated_at") SELECT ?, ?, ?, ?, 1, ?, NULL, ?, ? FROM ( SELECT "tra_schema_versions"."version" FROM "tra_schema_versions" WHERE "tra_schema_versions"."graph_id" = ? AND "tra_schema_versions"."version" = ? AND "tra_schema_versions"."is_active" = TRUE ) AS "schema_fence" RETURNING *
### insertNodeNoReturn: fulfilled
INSERT INTO "tra_nodes" ("graph_id", "kind", "id", "props", "version", "valid_from", "valid_to", "created_at", "updated_at") VALUES ( ?, ?, ?, ?, 1, ?, NULL, ?, ? )
### insertNodesBatch: fulfilled
INSERT INTO "tra_nodes" ("graph_id", "kind", "id", "props", "version", "valid_from", "valid_to", "created_at", "updated_at") VALUES (?, ?, ?, ?, 1, ?, NULL, ?, ?)
### insertNodesBatchReturning: fulfilled
INSERT INTO "tra_nodes" ("graph_id", "kind", "id", "props", "version", "valid_from", "valid_to", "created_at", "updated_at") VALUES (?, ?, ?, ?, 1, ?, NULL, ?, ?) RETURNING *
### updateNode: fulfilled
UPDATE "tra_nodes" SET "props" = ?, "updated_at" = ? WHERE "tra_nodes"."graph_id" = ? AND "tra_nodes"."kind" = ? AND "tra_nodes"."id" = ? AND "tra_nodes"."deleted_at" IS NULL RETURNING *
### updateResolvedNodesBatch: fulfilled
WITH "expected_updates" ("graph_id", "kind", "id", "props", "expected_version", "expected_props") AS MATERIALIZED ( SELECT CAST(? AS text), CAST(? AS text), "column1", "column2", "column3", "column4" FROM (VALUES (CAST(? AS text), CAST(? AS text), CAST(? AS integer), CAST(? AS text))) AS "given" ) , "eligible_updates" ("id") AS ( SELECT "tra_nodes"."id" FROM "tra_nodes" JOIN "expected_updates" ON "tra_nodes"."graph_id" = "expected_updates"."graph_id" AND "tra_nodes"."kind" = "expected_updates"."kind" AND "tra_nodes"."id" = "expected_updates"."id" AND "tra_nodes"."version" = "expected_updates"."expected_version" AND "tra_nodes"."props" = "expected_updates"."expected_props" WHERE "tra_nodes"."deleted_at" IS NULL ORDER BY "tra_nodes"."id" ) UPDATE "tra_nodes" SET "props" = "expected_updates"."props", "updated_at" = ?, "version" = "tra_nodes"."version" + 1 FROM "expected_updates" WHERE "tra_nodes"."graph_id" = "expected_updates"."graph_id" AND "tra_nodes"."kind" = "expected_updates"."kind" AND "tra_nodes"."id" = "expected_updates"."id" AND "tra_nodes"."deleted_at" IS NULL AND "tra_nodes"."version" = "expected_updates"."expected_version" AND "tra_nodes"."props" = "expected_updates"."expected_props" AND (SELECT COUNT(*) FROM "eligible_updates") = ? RETURNING "tra_nodes"."graph_id", "tra_nodes"."kind", "tra_nodes"."id", "tra_nodes"."props", "tra_nodes"."version", "tra_nodes"."valid_from", "tra_nodes"."valid_to", "tra_nodes"."created_at", "tra_nodes"."updated_at", "tra_nodes"."deleted_at"
### compareAndSetNode: rejected ConfigurationError CONFIGURATION_ERROR
### updateNodeSet: fulfilled
WITH "tg_set_keys" AS MATERIALIZED ( SELECT DISTINCT CAST(? AS TEXT) AS "tg_set_key_graph_id", CAST(? AS TEXT) AS "tg_set_key_kind", tg_set_candidates."id" COLLATE BINARY AS "tg_set_key_id" FROM (SELECT 't1' AS id) AS tg_set_candidates ) UPDATE "tra_nodes" SET "props" = json_set("props", '$."name"', json(?)), "updated_at" = ?, "version" = "version" + 1 WHERE "tra_nodes"."deleted_at" IS NULL AND ("tra_nodes"."graph_id", "tra_nodes"."kind", "tra_nodes"."id", "tra_nodes"."version") IN ( SELECT "tg_set_selected"."graph_id", "tg_set_selected"."kind", "tg_set_selected"."id", "tg_set_selected"."version" FROM "tg_set_keys" JOIN "tra_nodes" AS "tg_set_selected" ON "tg_set_selected"."graph_id" = "tg_set_keys"."tg_set_key_graph_id" AND "tg_set_selected"."kind" = "tg_set_keys"."tg_set_key_kind" AND "tg_set_selected"."id" = "tg_set_keys"."tg_set_key_id" ) RETURNING *
### deleteNode: fulfilled
UPDATE "tra_nodes" SET "deleted_at" = ? WHERE "tra_nodes"."graph_id" = ? AND "tra_nodes"."kind" = ? AND "tra_nodes"."id" = ? AND "tra_nodes"."deleted_at" IS NULL
### hardDeleteNode: fulfilled
select "graph_id", "logical_name", "owner", "table_name", "signature", "materialized_at", "last_attempted_at", "last_error" from "tra_contribution_materializations" where "tra_contribution_materializations"."graph_id" = ?
select "graph_id", "logical_name", "owner", "table_name", "signature", "materialized_at", "last_attempted_at", "last_error" from "tra_contribution_materializations" where "tra_contribution_materializations"."graph_id" = ?
DELETE FROM "tra_uniques" WHERE "tra_uniques"."graph_id" = ? AND "tra_uniques"."concrete_kind" = ? AND "tra_uniques"."node_id" IN (?)
DELETE FROM "tra_fulltext" WHERE "graph_id" = ? AND "node_kind" = ? AND "node_id" = ?
DELETE FROM "tra_edges" WHERE ( ("tra_edges"."graph_id" = ? AND "tra_edges"."from_kind" = ? AND "tra_edges"."from_id" = ?) OR ("tra_edges"."graph_id" = ? AND "tra_edges"."to_kind" = ? AND "tra_edges"."to_id" = ?) ) RETURNING "tra_edges"."id"
DELETE FROM "tra_nodes" WHERE "tra_nodes"."graph_id" = ? AND "tra_nodes"."kind" = ? AND "tra_nodes"."id" = ?
### hardDeleteNodesBatch: fulfilled
select "graph_id", "logical_name", "owner", "table_name", "signature", "materialized_at", "last_attempted_at", "last_error" from "tra_contribution_materializations" where "tra_contribution_materializations"."graph_id" = ?
select "graph_id", "logical_name", "owner", "table_name", "signature", "materialized_at", "last_attempted_at", "last_error" from "tra_contribution_materializations" where "tra_contribution_materializations"."graph_id" = ?
DELETE FROM "tra_uniques" WHERE "tra_uniques"."graph_id" = ? AND "tra_uniques"."concrete_kind" = ? AND "tra_uniques"."node_id" IN (?)
DELETE FROM "tra_fulltext" WHERE "graph_id" = ? AND "node_kind" = ? AND "node_id" IN (?)
DELETE FROM "tra_edges" WHERE "tra_edges"."graph_id" = ? AND ( ("tra_edges"."from_kind" = ? AND "tra_edges"."from_id" IN (?)) OR ("tra_edges"."to_kind" = ? AND "tra_edges"."to_id" IN (?)) ) RETURNING "tra_edges"."id"
DELETE FROM "tra_nodes" WHERE "tra_nodes"."graph_id" = ? AND "tra_nodes"."kind" = ? AND "tra_nodes"."id" IN (?) RETURNING "tra_nodes"."id"
### insertEdge: fulfilled
INSERT INTO "tra_edges" ("graph_id", "id", "kind", "from_kind", "from_id", "to_kind", "to_id", "props", "match_identity_name", "match_identity_key", "valid_from", "valid_to", "created_at", "updated_at") VALUES ( ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, NULL, ?, ? ) RETURNING *
### insertEdgeNoReturn: fulfilled
INSERT INTO "tra_edges" ("graph_id", "id", "kind", "from_kind", "from_id", "to_kind", "to_id", "props", "match_identity_name", "match_identity_key", "valid_from", "valid_to", "created_at", "updated_at") VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, NULL, ?, ?)
### insertEdgesBatch: fulfilled
INSERT INTO "tra_edges" ("graph_id", "id", "kind", "from_kind", "from_id", "to_kind", "to_id", "props", "match_identity_name", "match_identity_key", "valid_from", "valid_to", "created_at", "updated_at") VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, NULL, ?, ?)
### insertEdgesBatchReturning: fulfilled
INSERT INTO "tra_edges" ("graph_id", "id", "kind", "from_kind", "from_id", "to_kind", "to_id", "props", "match_identity_name", "match_identity_key", "valid_from", "valid_to", "created_at", "updated_at") VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, NULL, ?, ?) RETURNING *
### insertEdgesDurableBatchReturning: rejected CompilerInvariantError COMPILER_INVARIANT_ERROR
### updateEdge: fulfilled
UPDATE "tra_edges" SET "props" = ?, "updated_at" = ? WHERE "tra_edges"."graph_id" = ? AND "tra_edges"."id" = ? AND "tra_edges"."deleted_at" IS NULL RETURNING *
### updateEdgePropsBatch: fulfilled
WITH "edge_updates" ("graph_id", "kind", "id", "props") AS MATERIALIZED ( SELECT CAST(? AS text), CAST(? AS text), "column1", "column2" FROM (VALUES (CAST(? AS text), CAST(? AS text))) AS "given" ) UPDATE "tra_edges" SET "props" = "edge_updates"."props", "updated_at" = ? FROM "edge_updates" WHERE "tra_edges"."graph_id" = "edge_updates"."graph_id" AND "tra_edges"."kind" = "edge_updates"."kind" AND "tra_edges"."id" = "edge_updates"."id" AND "tra_edges"."deleted_at" IS NULL RETURNING "tra_edges"."graph_id", "tra_edges"."id", "tra_edges"."kind", "tra_edges"."from_kind", "tra_edges"."from_id", "tra_edges"."to_kind", "tra_edges"."to_id", "tra_edges"."props", "tra_edges"."match_identity_name", "tra_edges"."match_identity_key", "tra_edges"."valid_from", "tra_edges"."valid_to", "tra_edges"."created_at", "tra_edges"."updated_at", "tra_edges"."deleted_at"
### deleteEdge: fulfilled
UPDATE "tra_edges" SET "deleted_at" = ? WHERE "tra_edges"."graph_id" = ? AND "tra_edges"."id" = ? AND "tra_edges"."deleted_at" IS NULL
### deleteEdgesBatch: fulfilled
UPDATE "tra_edges" SET "deleted_at" = ? WHERE "tra_edges"."graph_id" = ? AND "tra_edges"."id" IN (?) AND "tra_edges"."deleted_at" IS NULL
### hardDeleteEdge: fulfilled
DELETE FROM "tra_edges" WHERE "tra_edges"."graph_id" = ? AND "tra_edges"."id" = ? RETURNING "tra_edges"."id"
### hardDeleteEdgesBatch: fulfilled
DELETE FROM "tra_edges" WHERE "tra_edges"."graph_id" = ? AND "tra_edges"."id" IN (?) RETURNING "tra_edges"."id"
### commands.execute: rejected CompilerInvariantError COMPILER_INVARIANT_ERROR
### insertUnique: fulfilled
INSERT INTO "tra_uniques" ("graph_id", "node_kind", "constraint_name", "key", "node_id", "concrete_kind", "deleted_at") VALUES ( ?, ?, ?, ?, ?, ?, NULL ) ON CONFLICT ("graph_id", "node_kind", "constraint_name", "key") DO UPDATE SET "node_id" = CASE WHEN "node_id" = ? AND "concrete_kind" = ? THEN ? WHEN "deleted_at" IS NOT NULL THEN ? ELSE "node_id" END, "concrete_kind" = CASE WHEN "node_id" = ? AND "concrete_kind" = ? THEN ? WHEN "deleted_at" IS NOT NULL THEN ? ELSE "concrete_kind" END, "deleted_at" = CASE WHEN "node_id" = ? AND "concrete_kind" = ? THEN NULL WHEN "deleted_at" IS NOT NULL THEN NULL ELSE "deleted_at" END RETURNING "node_id" as node_id, "concrete_kind" as concrete_kind
### insertUniqueBatch: fulfilled
INSERT INTO "tra_uniques" ("graph_id", "node_kind", "constraint_name", "key", "node_id", "concrete_kind", "deleted_at") VALUES (?, ?, ?, ?, ?, ?, NULL) ON CONFLICT ("graph_id", "node_kind", "constraint_name", "key") DO UPDATE SET "node_id" = CASE WHEN "node_id" = excluded."node_id" AND "concrete_kind" = excluded."concrete_kind" THEN excluded."node_id" WHEN "deleted_at" IS NOT NULL THEN excluded."node_id" ELSE "node_id" END, "concrete_kind" = CASE WHEN "node_id" = excluded."node_id" AND "concrete_kind" = excluded."concrete_kind" THEN excluded."concrete_kind" WHEN "deleted_at" IS NOT NULL THEN excluded."concrete_kind" ELSE "concrete_kind" END, "deleted_at" = CASE WHEN "node_id" = excluded."node_id" AND "concrete_kind" = excluded."concrete_kind" THEN NULL WHEN "deleted_at" IS NOT NULL THEN NULL ELSE "deleted_at" END RETURNING "node_kind" as node_kind, "constraint_name" as constraint_name, "key" as key, "node_id" as node_id, "concrete_kind" as concrete_kind
### deleteUnique: fulfilled
UPDATE "tra_uniques" SET "deleted_at" = ? WHERE "tra_uniques"."graph_id" = ? AND "tra_uniques"."concrete_kind" = ? AND "tra_uniques"."node_id" = ? AND "tra_uniques"."constraint_name" = ? AND "tra_uniques"."key" = ? AND "tra_uniques"."node_kind" = ? AND "tra_uniques"."deleted_at" IS NULL
### releaseUniquesByOwner: fulfilled
UPDATE "tra_uniques" SET "deleted_at" = ? WHERE "tra_uniques"."graph_id" = ? AND "tra_uniques"."concrete_kind" = ? AND "tra_uniques"."node_id" = ? AND "tra_uniques"."deleted_at" IS NULL AND "tra_uniques"."constraint_name" IN (?)
### hardDeleteUniquesByNodeIds: fulfilled
DELETE FROM "tra_uniques" WHERE "tra_uniques"."graph_id" = ? AND "tra_uniques"."concrete_kind" = ? AND "tra_uniques"."node_id" IN (?)
### hardDeleteUniquesByConstraints: fulfilled
DELETE FROM "tra_uniques" WHERE "tra_uniques"."graph_id" = ? AND "tra_uniques"."concrete_kind" = ? AND "tra_uniques"."node_id" IN (?) AND "tra_uniques"."constraint_name" IN (?) AND "tra_uniques"."deleted_at" IS NULL
### hardDeleteUniquesByConcreteKind: fulfilled
DELETE FROM "tra_uniques" WHERE "graph_id" = ? AND "concrete_kind" = ?
### claimEdgeCardinality: fulfilled
INSERT INTO "tra_edge_claims" ("graph_id", "axis", "key", "edge_id", "updated_at") VALUES (?, ?, ?, ?, ?) ON CONFLICT ("graph_id", "axis", "key") DO UPDATE SET "updated_at" = "tra_edge_claims"."updated_at" RETURNING "axis" as axis, "key" as key, "edge_id" as holder_edge_id
### claimEdgeCardinalityGuarded: fulfilled
INSERT INTO "tra_edge_claims" ( "graph_id", "axis", "key", "edge_id", "updated_at" ) SELECT ?, ?, ?, ?, ? WHERE NOT EXISTS ( SELECT 1 FROM "tra_edges" WHERE "tra_edges"."graph_id" = ? AND "tra_edges"."id" <> ? AND "tra_edges"."deleted_at" IS NULL AND "tra_edges"."kind" = ? AND "tra_edges"."from_kind" = ? AND "tra_edges"."from_id" = ? ) ON CONFLICT ( "graph_id", "axis", "key" ) DO UPDATE SET "updated_at" = "tra_edge_claims"."updated_at" RETURNING "edge_id" AS holder_edge_id
### claimEdgeCardinalityBatch: fulfilled
INSERT INTO "tra_edge_claims" ("graph_id", "axis", "key", "edge_id", "updated_at") VALUES (?, ?, ?, ?, ?) ON CONFLICT ("graph_id", "axis", "key") DO UPDATE SET "updated_at" = "tra_edge_claims"."updated_at" RETURNING "axis" as axis, "key" as key, "edge_id" as holder_edge_id
### purgeEdgeClaims: fulfilled
DELETE FROM "tra_edge_claims" WHERE "graph_id" = ? AND "edge_id" IN (?)
### upsertFulltext: fulfilled
select "graph_id", "logical_name", "owner", "table_name", "signature", "materialized_at", "last_attempted_at", "last_error" from "tra_contribution_materializations" where "tra_contribution_materializations"."graph_id" = ?
select "graph_id", "logical_name", "owner", "table_name", "signature", "materialized_at", "last_attempted_at", "last_error" from "tra_contribution_materializations" where "tra_contribution_materializations"."graph_id" = ?
DELETE FROM "tra_fulltext" WHERE "graph_id" = ? AND "node_kind" = ? AND "node_id" = ?
INSERT INTO "tra_fulltext" (graph_id, node_kind, node_id, content, language, updated_at) VALUES (?, ?, ?, ?, ?, ?)
### upsertFulltextBatch: fulfilled
select "graph_id", "logical_name", "owner", "table_name", "signature", "materialized_at", "last_attempted_at", "last_error" from "tra_contribution_materializations" where "tra_contribution_materializations"."graph_id" = ?
select "graph_id", "logical_name", "owner", "table_name", "signature", "materialized_at", "last_attempted_at", "last_error" from "tra_contribution_materializations" where "tra_contribution_materializations"."graph_id" = ?
DELETE FROM "tra_fulltext" WHERE "graph_id" = ? AND "node_kind" = ? AND "node_id" IN (?)
INSERT INTO "tra_fulltext" (graph_id, node_kind, node_id, content, language, updated_at) VALUES ( ?, ?, ?, ?, ?, ? )
### deleteFulltext: fulfilled
select "graph_id", "logical_name", "owner", "table_name", "signature", "materialized_at", "last_attempted_at", "last_error" from "tra_contribution_materializations" where "tra_contribution_materializations"."graph_id" = ?
select "graph_id", "logical_name", "owner", "table_name", "signature", "materialized_at", "last_attempted_at", "last_error" from "tra_contribution_materializations" where "tra_contribution_materializations"."graph_id" = ?
DELETE FROM "tra_fulltext" WHERE "graph_id" = ? AND "node_kind" = ? AND "node_id" = ?
### deleteFulltextBatch: fulfilled
select "graph_id", "logical_name", "owner", "table_name", "signature", "materialized_at", "last_attempted_at", "last_error" from "tra_contribution_materializations" where "tra_contribution_materializations"."graph_id" = ?
select "graph_id", "logical_name", "owner", "table_name", "signature", "materialized_at", "last_attempted_at", "last_error" from "tra_contribution_materializations" where "tra_contribution_materializations"."graph_id" = ?
DELETE FROM "tra_fulltext" WHERE "graph_id" = ? AND "node_kind" = ? AND "node_id" IN (?)
### recordIndexMaterialization: fulfilled
insert into "tra_index_materializations" ("index_name", "graph_id", "entity", "kind", "signature", "schema_version", "materialized_at", "last_attempted_at", "last_error") values (?, ?, ?, ?, ?, ?, ?, ?, null) on conflict ("tra_index_materializations"."index_name") do update set "graph_id" = excluded."graph_id", "entity" = excluded."entity", "kind" = excluded."kind", "signature" = excluded."signature", "schema_version" = excluded."schema_version", "materialized_at" = excluded."materialized_at", "last_attempted_at" = excluded."last_attempted_at", "last_error" = excluded."last_error"
### recordContributionMaterialization: fulfilled
insert into "tra_contribution_materializations" ("graph_id", "logical_name", "owner", "table_name", "signature", "materialized_at", "last_attempted_at", "last_error") values (?, ?, ?, ?, ?, ?, ?, null) on conflict ("tra_contribution_materializations"."graph_id", "tra_contribution_materializations"."logical_name", "tra_contribution_materializations"."owner", "tra_contribution_materializations"."table_name") do update set "signature" = excluded."signature", "materialized_at" = excluded."materialized_at", "last_attempted_at" = excluded."last_attempted_at", "last_error" = excluded."last_error"
### rebuildContribution: fulfilled
CREATE TABLE IF NOT EXISTS "tra_contribution_materializations" ( "graph_id" TEXT NOT NULL, "logical_name" TEXT NOT NULL, "owner" TEXT NOT NULL, "table_name" TEXT NOT NULL, "signature" TEXT NOT NULL, "materialized_at" TEXT, "last_attempted_at" TEXT NOT NULL, "last_error" TEXT, PRIMARY KEY ("graph_id", "logical_name", "owner", "table_name") );
select "graph_id", "logical_name", "owner", "table_name", "signature", "materialized_at", "last_attempted_at", "last_error" from "tra_contribution_materializations" where "tra_contribution_materializations"."graph_id" = ?
select "graph_id", "logical_name", "owner", "table_name", "signature", "materialized_at", "last_attempted_at", "last_error" from "tra_contribution_materializations" where "tra_contribution_materializations"."graph_id" = ?
SELECT name AS table_name FROM sqlite_master WHERE type IN ('table', 'view') AND name = ?
SELECT DISTINCT "graph_id" FROM "tra_fulltext" WHERE "graph_id" <> ? LIMIT ?
savepoint sp0
SELECT DISTINCT "graph_id" FROM "tra_fulltext" WHERE "graph_id" <> ? LIMIT ?
DROP TABLE IF EXISTS "tra_fulltext";
CREATE VIRTUAL TABLE IF NOT EXISTS "tra_fulltext" USING fts5( graph_id UNINDEXED, node_kind UNINDEXED, node_id UNINDEXED, language UNINDEXED, updated_at UNINDEXED, content, tokenize='porter unicode61 remove_diacritics 2' );
INSERT INTO "tra_contribution_materializations" (graph_id, logical_name, owner, table_name, signature, materialized_at, last_attempted_at, last_error) VALUES ( ?, ?, ?, ?, ?, ?, ?, NULL ) ON CONFLICT (graph_id, logical_name, owner, table_name) DO UPDATE SET signature = excluded.signature, materialized_at = excluded.materialized_at, last_attempted_at = excluded.last_attempted_at, last_error = excluded.last_error
INSERT INTO "tra_contribution_materializations" (graph_id, logical_name, owner, table_name, signature, materialized_at, last_attempted_at, last_error) VALUES ( ?, ?, ?, ?, ?, ?, ?, NULL ) ON CONFLICT (graph_id, logical_name, owner, table_name) DO UPDATE SET signature = excluded.signature, materialized_at = excluded.materialized_at, last_attempted_at = excluded.last_attempted_at, last_error = excluded.last_error
release savepoint sp0
### repairContributions: fulfilled
select "graph_id", "logical_name", "owner", "table_name", "signature", "materialized_at", "last_attempted_at", "last_error" from "tra_contribution_materializations" where "tra_contribution_materializations"."graph_id" = ?
select "graph_id", "logical_name", "owner", "table_name", "signature", "materialized_at", "last_attempted_at", "last_error" from "tra_contribution_materializations" where "tra_contribution_materializations"."graph_id" = ?
SELECT name AS table_name FROM sqlite_master WHERE type IN ('table', 'view') AND name = ?
select "graph_id", "logical_name", "owner", "table_name", "signature", "materialized_at", "last_attempted_at", "last_error" from "tra_contribution_materializations" where "tra_contribution_materializations"."graph_id" = ?
select "graph_id", "logical_name", "owner", "table_name", "signature", "materialized_at", "last_attempted_at", "last_error" from "tra_contribution_materializations" where "tra_contribution_materializations"."graph_id" = ?
SELECT name AS table_name FROM sqlite_master WHERE type IN ('table', 'view') AND name = ?
### recordKindRemoval: fulfilled
insert into "tra_kind_removals" ("graph_id", "kind_name", "entity", "schema_version", "removed_at", "last_attempted_at", "last_error") values (?, ?, ?, ?, null, ?, null) on conflict ("tra_kind_removals"."graph_id", "tra_kind_removals"."kind_name", "tra_kind_removals"."entity", "tra_kind_removals"."schema_version") do update set "entity" = excluded."entity", "schema_version" = excluded."schema_version", "removed_at" = COALESCE(excluded."removed_at", "tra_kind_removals"."removed_at"), "last_attempted_at" = excluded."last_attempted_at", "last_error" = excluded."last_error"
### setReconciliationMarker: fulfilled
insert into "tra_reconciliation_markers" ("graph_id", "reconciled_to_version") values (?, ?) on conflict ("tra_reconciliation_markers"."graph_id") do update set "reconciled_to_version" = ?
### refreshStatistics: fulfilled
PRAGMA analysis_limit = 1000
ANALYZE "tra_nodes"
ANALYZE "tra_edges"
ANALYZE "tra_uniques"
ANALYZE "tra_fulltext"
ANALYZE "tra_recorded_nodes"
ANALYZE "tra_recorded_edges"
ANALYZE "tra_recorded_clock"
ANALYZE "tra_recorded_identity_assertions"
ANALYZE "tra_identity_assertions"
ANALYZE "tra_identity_closure"
ANALYZE "tra_identity_separation"
ANALYZE sqlite_schema;
INSERT INTO sqlite_stat1 (tbl, idx, stat) WITH selectivity(name, matches) AS (VALUES ('history_id', 1), ('id', 4), ('from_id', 20), ('to_id', 20), ('created_at', 10), ('recorded_from', 10), ('from_kind', 200000), ('to_kind', 200000), ('kind', 100000)), key_column AS ( SELECT relation.name AS tbl, list.name AS idx, info.seqno, list."unique" AND NOT list.partial AND info.seqno = max(info.seqno) OVER ( PARTITION BY relation.name, list.name ) AS completes_unique_key, min(CASE info.cid WHEN -2 THEN 100 ELSE coalesce(selectivity.matches, 1000000) END ) OVER ( PARTITION BY relation.name, list.name ORDER BY info.seqno ) AS matches FROM sqlite_schema AS relation JOIN pragma_index_list(relation.name) AS list JOIN pragma_index_info(list.name) AS info LEFT JOIN selectivity ON selectivity.name = info.name WHERE relation.type = 'table' AND relation.name IN ('tra_nodes', 'tra_edges', 'tra_recorded_nodes', 'tra_recorded_edges') AND relation.name NOT IN (SELECT tbl FROM sqlite_stat1) ) SELECT tbl, idx, '1000000 ' || group_concat( CASE WHEN completes_unique_key THEN 1 ELSE matches END, ' ' ) FROM (SELECT * FROM key_column ORDER BY tbl, idx, seqno) GROUP BY tbl, idx;
ANALYZE sqlite_schema;
### commitSchemaVersion: fulfilled
select "version" from "tra_base_schema_versions" where "tra_base_schema_versions"."installation" = ?
savepoint sp0
SELECT * FROM "tra_schema_versions" WHERE "tra_schema_versions"."graph_id" = ? AND "tra_schema_versions"."version" = ?
SELECT * FROM "tra_schema_versions" WHERE "tra_schema_versions"."graph_id" = ? AND "tra_schema_versions"."is_active" = 1
UPDATE "tra_schema_versions" SET "is_active" = 0 WHERE "tra_schema_versions"."graph_id" = ?
INSERT INTO "tra_schema_versions" ("graph_id", "version", "schema_hash", "schema_doc", "created_at", "is_active") VALUES ( ?, ?, ?, ?, ?, 1 ) RETURNING *
release savepoint sp0
### commitSchemaVersionIfKindsEmpty: fulfilled
select "version" from "tra_base_schema_versions" where "tra_base_schema_versions"."installation" = ?
savepoint sp0
SELECT * FROM "tra_schema_versions" WHERE "tra_schema_versions"."graph_id" = ? AND "tra_schema_versions"."version" = ?
SELECT * FROM "tra_schema_versions" WHERE "tra_schema_versions"."graph_id" = ? AND "tra_schema_versions"."is_active" = 1
SELECT COUNT(*) as count FROM "tra_nodes" WHERE "tra_nodes"."graph_id" = ? AND "tra_nodes"."kind" = ?
release savepoint sp0
### commitSchemaVersionWithPreflight: fulfilled
select "version" from "tra_base_schema_versions" where "tra_base_schema_versions"."installation" = ?
savepoint sp0
SELECT * FROM "tra_schema_versions" WHERE "tra_schema_versions"."graph_id" = ? AND "tra_schema_versions"."version" = ?
SELECT * FROM "tra_schema_versions" WHERE "tra_schema_versions"."graph_id" = ? AND "tra_schema_versions"."is_active" = 1
UPDATE "tra_schema_versions" SET "is_active" = 0 WHERE "tra_schema_versions"."graph_id" = ?
INSERT INTO "tra_schema_versions" ("graph_id", "version", "schema_hash", "schema_doc", "created_at", "is_active") VALUES ( ?, ?, ?, ?, ?, 1 ) RETURNING *
release savepoint sp0
### instantiateGraphTemplate: fulfilled
INSERT INTO "tra_schema_versions" (graph_id, version, schema_hash, schema_doc, created_at, is_active) SELECT ?, 1, ?, json_set(schema_doc, '$.graphId', ?, '$.version', 1, '$.generatedAt', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')), strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 1 FROM "tra_graph_templates" WHERE template_id = ? AND schema_hash = ? AND NOT EXISTS ( SELECT 1 FROM "tra_schema_versions" WHERE graph_id = ? AND (version != 1 OR schema_hash != ? OR is_active != 1) ) ON CONFLICT(graph_id, version) DO UPDATE SET schema_hash = excluded.schema_hash WHERE schema_hash = excluded.schema_hash AND is_active = 1 RETURNING *
### registerGraphTemplate: fulfilled
insert into "tra_graph_templates" ("template_id", "schema_hash", "schema_doc", "created_at") values (?, ?, ?, ?) on conflict do nothing
select "template_id", "schema_hash", "schema_doc", "created_at" from "tra_graph_templates" where "tra_graph_templates"."template_id" = ?
### setActiveVersion: fulfilled
savepoint sp0
SELECT * FROM "tra_schema_versions" WHERE "tra_schema_versions"."graph_id" = ? AND "tra_schema_versions"."is_active" = 1
SELECT * FROM "tra_schema_versions" WHERE "tra_schema_versions"."graph_id" = ? AND "tra_schema_versions"."version" = ?
UPDATE "tra_schema_versions" SET "is_active" = 0 WHERE "tra_schema_versions"."graph_id" = ?
UPDATE "tra_schema_versions" SET "is_active" = 1 WHERE "tra_schema_versions"."graph_id" = ? AND "tra_schema_versions"."version" = ?
release savepoint sp0
### setActiveVersionWithPreflight: fulfilled
savepoint sp0
SELECT * FROM "tra_schema_versions" WHERE "tra_schema_versions"."graph_id" = ? AND "tra_schema_versions"."is_active" = 1
SELECT * FROM "tra_schema_versions" WHERE "tra_schema_versions"."graph_id" = ? AND "tra_schema_versions"."version" = ?
UPDATE "tra_schema_versions" SET "is_active" = 0 WHERE "tra_schema_versions"."graph_id" = ?
UPDATE "tra_schema_versions" SET "is_active" = 1 WHERE "tra_schema_versions"."graph_id" = ? AND "tra_schema_versions"."version" = ?
release savepoint sp0
### lockSchemaVersionForWrite: rejected ConfigurationError CONFIGURATION_ERROR
### adoptBaseSchema: fulfilled
select "version" from "tra_base_schema_versions" where "tra_base_schema_versions"."installation" = ?
### assertBaseSchemaCurrent: fulfilled
select "version" from "tra_base_schema_versions" where "tra_base_schema_versions"."installation" = ?
### bootstrapTables: fulfilled
select "version" from "tra_base_schema_versions" where "tra_base_schema_versions"."installation" = ?
CREATE TABLE IF NOT EXISTS "tra_nodes" ( "graph_id" TEXT NOT NULL, "kind" TEXT NOT NULL, "id" TEXT NOT NULL, "props" TEXT NOT NULL, "version" INTEGER NOT NULL DEFAULT 1, "valid_from" TEXT, "valid_to" TEXT, "created_at" TEXT NOT NULL, "updated_at" TEXT NOT NULL, "deleted_at" TEXT, PRIMARY KEY ("graph_id", "kind", "id") );
CREATE INDEX IF NOT EXISTS "tra_nodes_kind_created_idx" ON "tra_nodes" ("graph_id", "kind", "deleted_at", "created_at");
CREATE INDEX IF NOT EXISTS "tra_nodes_deleted_idx" ON "tra_nodes" ("graph_id", "deleted_at");
CREATE INDEX IF NOT EXISTS "tra_nodes_valid_idx" ON "tra_nodes" ("graph_id", "valid_from", "valid_to");
CREATE INDEX IF NOT EXISTS "tra_nodes_id_idx" ON "tra_nodes" ("graph_id", "id");
CREATE TABLE IF NOT EXISTS "tra_edges" ( "graph_id" TEXT NOT NULL, "id" TEXT NOT NULL, "kind" TEXT NOT NULL, "from_kind" TEXT NOT NULL, "from_id" TEXT NOT NULL, "to_kind" TEXT NOT NULL, "to_id" TEXT NOT NULL, "props" TEXT NOT NULL, "match_identity_name" TEXT, "match_identity_key" TEXT, "valid_from" TEXT, "valid_to" TEXT, "created_at" TEXT NOT NULL, "updated_at" TEXT NOT NULL, "deleted_at" TEXT, PRIMARY KEY ("graph_id", "id"), CONSTRAINT "tra_edges_match_identity_pair_check" CHECK (("match_identity_name" IS NULL) = ("match_identity_key" IS NULL)) );
CREATE UNIQUE INDEX IF NOT EXISTS "tra_edges_match_identity_uq" ON "tra_edges" ("graph_id", "kind", "match_identity_name", "match_identity_key");
CREATE INDEX IF NOT EXISTS "tra_edges_from_idx" ON "tra_edges" ("graph_id", "from_kind", "from_id", "kind", "to_kind", "deleted_at", "valid_from", "valid_to", "to_id");
CREATE INDEX IF NOT EXISTS "tra_edges_to_idx" ON "tra_edges" ("graph_id", "to_kind", "to_id", "kind", "from_kind", "deleted_at", "valid_from", "valid_to", "from_id");
CREATE INDEX IF NOT EXISTS "tra_edges_kind_created_idx" ON "tra_edges" ("graph_id", "kind", "deleted_at", "created_at");
CREATE INDEX IF NOT EXISTS "tra_edges_deleted_idx" ON "tra_edges" ("graph_id", "deleted_at");
CREATE INDEX IF NOT EXISTS "tra_edges_valid_idx" ON "tra_edges" ("graph_id", "valid_from", "valid_to");
CREATE INDEX IF NOT EXISTS "tra_edges_cardinality_idx" ON "tra_edges" ("graph_id", "kind", "from_kind", "from_id", "valid_to");
CREATE TABLE IF NOT EXISTS "tra_recorded_nodes" ( "history_id" TEXT NOT NULL, "graph_id" TEXT NOT NULL, "kind" TEXT NOT NULL, "id" TEXT NOT NULL, "props" TEXT NOT NULL, "version" INTEGER NOT NULL, "valid_from" TEXT, "valid_to" TEXT, "created_at" TEXT NOT NULL, "updated_at" TEXT NOT NULL, "deleted_at" TEXT, "recorded_from" INTEGER NOT NULL, "recorded_to" INTEGER NOT NULL, "op" TEXT NOT NULL, "schema_version" INTEGER, "tx_id" TEXT, "meta" TEXT, PRIMARY KEY ("history_id") );
CREATE INDEX IF NOT EXISTS "tra_recorded_nodes_entity_idx" ON "tra_recorded_nodes" ("graph_id", "kind", "id", "recorded_from", "recorded_to");
CREATE INDEX IF NOT EXISTS "tra_recorded_nodes_open_idx" ON "tra_recorded_nodes" ("graph_id", "recorded_to");
CREATE INDEX IF NOT EXISTS "tra_recorded_nodes_valid_idx" ON "tra_recorded_nodes" ("graph_id", "valid_from", "valid_to");
CREATE INDEX IF NOT EXISTS "tra_recorded_nodes_id_idx" ON "tra_recorded_nodes" ("graph_id", "id");
CREATE INDEX IF NOT EXISTS "tra_recorded_nodes_since_idx" ON "tra_recorded_nodes" ("graph_id", "recorded_from");
CREATE TABLE IF NOT EXISTS "tra_recorded_edges" ( "history_id" TEXT NOT NULL, "graph_id" TEXT NOT NULL, "id" TEXT NOT NULL, "kind" TEXT NOT NULL, "from_kind" TEXT NOT NULL, "from_id" TEXT NOT NULL, "to_kind" TEXT NOT NULL, "to_id" TEXT NOT NULL, "props" TEXT NOT NULL, "valid_from" TEXT, "valid_to" TEXT, "created_at" TEXT NOT NULL, "updated_at" TEXT NOT NULL, "deleted_at" TEXT, "recorded_from" INTEGER NOT NULL, "recorded_to" INTEGER NOT NULL, "op" TEXT NOT NULL, "schema_version" INTEGER, "tx_id" TEXT, "meta" TEXT, PRIMARY KEY ("history_id") );
CREATE INDEX IF NOT EXISTS "tra_recorded_edges_entity_idx" ON "tra_recorded_edges" ("graph_id", "kind", "id", "recorded_from", "recorded_to");
CREATE INDEX IF NOT EXISTS "tra_recorded_edges_open_idx" ON "tra_recorded_edges" ("graph_id", "recorded_to");
CREATE INDEX IF NOT EXISTS "tra_recorded_edges_from_idx" ON "tra_recorded_edges" ("graph_id", "from_kind", "from_id", "kind", "to_kind", "recorded_from", "recorded_to");
CREATE INDEX IF NOT EXISTS "tra_recorded_edges_to_idx" ON "tra_recorded_edges" ("graph_id", "to_kind", "to_id", "kind", "from_kind", "recorded_from", "recorded_to");
CREATE INDEX IF NOT EXISTS "tra_recorded_edges_valid_idx" ON "tra_recorded_edges" ("graph_id", "valid_from", "valid_to");
CREATE INDEX IF NOT EXISTS "tra_recorded_edges_adjacency_from_idx" ON "tra_recorded_edges" ("graph_id", "from_kind", "from_id", "kind", "recorded_from", "id", "history_id");
CREATE INDEX IF NOT EXISTS "tra_recorded_edges_adjacency_to_idx" ON "tra_recorded_edges" ("graph_id", "to_kind", "to_id", "kind", "recorded_from", "id", "history_id");
CREATE INDEX IF NOT EXISTS "tra_recorded_edges_since_idx" ON "tra_recorded_edges" ("graph_id", "recorded_from");
CREATE TABLE IF NOT EXISTS "tra_recorded_clock" ( "graph_id" TEXT NOT NULL, "revision" INTEGER NOT NULL, "recorded_at" TEXT NOT NULL, "anchor_retention" TEXT, "erasure_floor" TEXT, PRIMARY KEY ("graph_id") );
CREATE TABLE IF NOT EXISTS "tra_recorded_anchors" ( "graph_id" TEXT NOT NULL, "origin" TEXT NOT NULL, "revision" INTEGER NOT NULL, "recorded_at" TEXT NOT NULL, PRIMARY KEY ("graph_id", "origin", "revision") );
CREATE INDEX IF NOT EXISTS "tra_recorded_anchors_time_idx" ON "tra_recorded_anchors" ("graph_id", "origin", "recorded_at", "revision");
CREATE TABLE IF NOT EXISTS "tra_store_operations" ( "graph_id" TEXT NOT NULL, "origin" TEXT NOT NULL, "scope" TEXT NOT NULL, "idempotency_key" TEXT NOT NULL, "operation_digest" TEXT NOT NULL, "evidence" TEXT NOT NULL, PRIMARY KEY ("graph_id", "origin", "scope", "idempotency_key") );
CREATE TABLE IF NOT EXISTS "tra_revision_origins" ( "graph_id" TEXT NOT NULL, "origin" TEXT NOT NULL, PRIMARY KEY ("graph_id") );
CREATE TABLE IF NOT EXISTS "tra_revision_changes" ( "entry_id" TEXT NOT NULL, "graph_id" TEXT NOT NULL, "revision" INTEGER NOT NULL, "complete" TEXT NOT NULL, "entity" TEXT NOT NULL, "kind" TEXT NOT NULL, "id" TEXT NOT NULL );
CREATE INDEX IF NOT EXISTS "tra_revision_changes_graph_revision_idx" ON "tra_revision_changes" ("graph_id", "revision");
CREATE TABLE IF NOT EXISTS "tra_identity_assertions" ( "graph_id" TEXT NOT NULL, "id" TEXT NOT NULL, "rel" TEXT NOT NULL, "a_kind" TEXT NOT NULL, "a_id" TEXT NOT NULL, "b_kind" TEXT NOT NULL, "b_id" TEXT NOT NULL, "valid_from" TEXT NOT NULL, "valid_to" TEXT, "created_at" TEXT NOT NULL, "updated_at" TEXT NOT NULL, "deleted_at" TEXT, "ended_by_kind" TEXT, "ended_by_id" TEXT, PRIMARY KEY ("graph_id", "id"), CONSTRAINT "tra_identity_assertions_ended_by_check" CHECK ((ended_by_kind IS NULL) = (ended_by_id IS NULL) AND (ended_by_kind IS NULL OR (valid_to IS NOT NULL AND ((ended_by_kind = a_kind AND ended_by_id = a_id) OR (ended_by_kind = b_kind AND ended_by_id = b_id))))) );
CREATE INDEX IF NOT EXISTS "tra_identity_assertions_a_idx" ON "tra_identity_assertions" ("graph_id", "a_kind", "a_id", "valid_to");
CREATE INDEX IF NOT EXISTS "tra_identity_assertions_b_idx" ON "tra_identity_assertions" ("graph_id", "b_kind", "b_id", "valid_to");
CREATE UNIQUE INDEX IF NOT EXISTS "tra_identity_assertions_current_pair_idx" ON "tra_identity_assertions" ("graph_id", "rel", "a_kind", "a_id", "b_kind", "b_id") WHERE "valid_to" IS NULL;
CREATE TABLE IF NOT EXISTS "tra_recorded_identity_assertions" ( "history_id" TEXT NOT NULL, "graph_id" TEXT NOT NULL, "id" TEXT NOT NULL, "rel" TEXT NOT NULL, "a_kind" TEXT NOT NULL, "a_id" TEXT NOT NULL, "b_kind" TEXT NOT NULL, "b_id" TEXT NOT NULL, "valid_from" TEXT NOT NULL, "valid_to" TEXT, "created_at" TEXT NOT NULL, "updated_at" TEXT NOT NULL, "deleted_at" TEXT, "ended_by_kind" TEXT, "ended_by_id" TEXT, "recorded_from" INTEGER NOT NULL, "recorded_to" INTEGER NOT NULL, "op" TEXT NOT NULL, "schema_version" INTEGER, "tx_id" TEXT, "meta" TEXT, PRIMARY KEY ("history_id") );
CREATE INDEX IF NOT EXISTS "tra_recorded_identity_assertions_entity_idx" ON "tra_recorded_identity_assertions" ("graph_id", "id", "recorded_from", "recorded_to");
CREATE INDEX IF NOT EXISTS "tra_recorded_identity_assertions_a_idx" ON "tra_recorded_identity_assertions" ("graph_id", "a_kind", "a_id", "recorded_from", "recorded_to");
CREATE INDEX IF NOT EXISTS "tra_recorded_identity_assertions_b_idx" ON "tra_recorded_identity_assertions" ("graph_id", "b_kind", "b_id", "recorded_from", "recorded_to");
CREATE INDEX IF NOT EXISTS "tra_recorded_identity_assertions_since_idx" ON "tra_recorded_identity_assertions" ("graph_id", "recorded_from");
CREATE TABLE IF NOT EXISTS "tra_identity_closure" ( "graph_id" TEXT NOT NULL, "member_kind" TEXT NOT NULL, "member_id" TEXT NOT NULL, "class_kind" TEXT NOT NULL, "class_id" TEXT NOT NULL, PRIMARY KEY ("graph_id", "member_kind", "member_id") );
CREATE INDEX IF NOT EXISTS "tra_identity_closure_class_idx" ON "tra_identity_closure" ("graph_id", "class_kind", "class_id");
CREATE TABLE IF NOT EXISTS "tra_identity_separation" ( "graph_id" TEXT NOT NULL, "class_key_low" TEXT NOT NULL, "class_key_high" TEXT NOT NULL, PRIMARY KEY ("graph_id", "class_key_low", "class_key_high"), CONSTRAINT "tra_identity_separation_ordered_pair_check" CHECK (class_key_low < class_key_high) );
CREATE INDEX IF NOT EXISTS "tra_identity_separation_high_idx" ON "tra_identity_separation" ("graph_id", "class_key_high");
CREATE TABLE IF NOT EXISTS "tra_identity_transitions" ( "graph_id" TEXT NOT NULL, "transition_id" TEXT NOT NULL, "recorded_revision" INTEGER NOT NULL, "recorded_at" TEXT NOT NULL, "valid_at" TEXT NOT NULL, "cause" TEXT NOT NULL, "class_kind" TEXT NOT NULL, "class_id" TEXT NOT NULL, "prior_class_kind" TEXT, "prior_class_id" TEXT, "assertion_ids" TEXT NOT NULL, "decision" TEXT, "tx_id" TEXT, "restored_at" TEXT, PRIMARY KEY ("graph_id", "transition_id") );
CREATE INDEX IF NOT EXISTS "tra_identity_transitions_class_idx" ON "tra_identity_transitions" ("graph_id", "class_kind", "class_id", "recorded_revision");
CREATE INDEX IF NOT EXISTS "tra_identity_transitions_revision_idx" ON "tra_identity_transitions" ("graph_id", "recorded_revision");
CREATE INDEX IF NOT EXISTS "tra_identity_transitions_prior_class_idx" ON "tra_identity_transitions" ("graph_id", "prior_class_kind", "prior_class_id", "recorded_revision");
CREATE TABLE IF NOT EXISTS "tra_identity_transition_retention" ( "graph_id" TEXT NOT NULL, "pruned_before_revision" INTEGER NOT NULL, "pruned_before_recorded_at" TEXT, "restored_pruned_before_revision" INTEGER, "restored_pruned_before_recorded_at" TEXT, PRIMARY KEY ("graph_id") );
CREATE TABLE IF NOT EXISTS "tra_uniques" ( "graph_id" TEXT NOT NULL, "node_kind" TEXT NOT NULL, "constraint_name" TEXT NOT NULL, "key" TEXT NOT NULL, "node_id" TEXT NOT NULL, "concrete_kind" TEXT NOT NULL, "deleted_at" TEXT, PRIMARY KEY ("graph_id", "node_kind", "constraint_name", "key") );
CREATE INDEX IF NOT EXISTS "tra_uniques_node_idx" ON "tra_uniques" ("graph_id", "concrete_kind", "node_id");
CREATE TABLE IF NOT EXISTS "tra_edge_claims" ( "graph_id" TEXT NOT NULL, "axis" TEXT NOT NULL, "key" TEXT NOT NULL, "edge_id" TEXT NOT NULL, "updated_at" TEXT NOT NULL, PRIMARY KEY ("graph_id", "axis", "key") );
CREATE INDEX IF NOT EXISTS "tra_edge_claims_edge_idx" ON "tra_edge_claims" ("graph_id", "edge_id");
CREATE TABLE IF NOT EXISTS "tra_fences" ( "key" TEXT NOT NULL, "generation" INTEGER NOT NULL, PRIMARY KEY ("key") );
CREATE TABLE IF NOT EXISTS "tra_base_schema_versions" ( "installation" INTEGER NOT NULL, "version" INTEGER NOT NULL, "updated_at" TEXT NOT NULL, PRIMARY KEY ("installation"), CONSTRAINT "tra_base_schema_versions_singleton_check" CHECK ("installation" = 1) );
CREATE TABLE IF NOT EXISTS "tra_schema_versions" ( "graph_id" TEXT NOT NULL, "version" INTEGER NOT NULL, "schema_hash" TEXT NOT NULL, "schema_doc" TEXT NOT NULL, "created_at" TEXT NOT NULL, "is_active" TEXT NOT NULL DEFAULT 0, PRIMARY KEY ("graph_id", "version") );
CREATE INDEX IF NOT EXISTS "tra_schema_versions_active_idx" ON "tra_schema_versions" ("graph_id", "is_active");
CREATE UNIQUE INDEX IF NOT EXISTS "tra_schema_versions_one_active_per_graph_idx" ON "tra_schema_versions" ("graph_id") WHERE "is_active" = 1;
CREATE TABLE IF NOT EXISTS "tra_graph_templates" ( "template_id" TEXT NOT NULL, "schema_hash" TEXT NOT NULL, "schema_doc" TEXT NOT NULL, "created_at" TEXT NOT NULL, PRIMARY KEY ("template_id") );
CREATE TABLE IF NOT EXISTS "tra_index_materializations" ( "index_name" TEXT NOT NULL, "graph_id" TEXT NOT NULL, "entity" TEXT NOT NULL, "kind" TEXT NOT NULL, "signature" TEXT NOT NULL, "schema_version" INTEGER NOT NULL, "materialized_at" TEXT, "last_attempted_at" TEXT NOT NULL, "last_error" TEXT, PRIMARY KEY ("index_name") );
CREATE TABLE IF NOT EXISTS "tra_contribution_materializations" ( "graph_id" TEXT NOT NULL, "logical_name" TEXT NOT NULL, "owner" TEXT NOT NULL, "table_name" TEXT NOT NULL, "signature" TEXT NOT NULL, "materialized_at" TEXT, "last_attempted_at" TEXT NOT NULL, "last_error" TEXT, PRIMARY KEY ("graph_id", "logical_name", "owner", "table_name") );
CREATE TABLE IF NOT EXISTS "tra_kind_removals" ( "graph_id" TEXT NOT NULL, "kind_name" TEXT NOT NULL, "entity" TEXT NOT NULL, "schema_version" INTEGER NOT NULL, "removed_at" TEXT, "last_attempted_at" TEXT NOT NULL, "last_error" TEXT, PRIMARY KEY ("graph_id", "kind_name", "entity", "schema_version") );
CREATE TABLE IF NOT EXISTS "tra_reconciliation_markers" ( "graph_id" TEXT NOT NULL, "reconciled_to_version" INTEGER NOT NULL, PRIMARY KEY ("graph_id") );
CREATE VIRTUAL TABLE IF NOT EXISTS "tra_fulltext" USING fts5( graph_id UNINDEXED, node_kind UNINDEXED, node_id UNINDEXED, language UNINDEXED, updated_at UNINDEXED, content, tokenize='porter unicode61 remove_diacritics 2' );
### ensureFulltextTable: fulfilled
select "graph_id", "logical_name", "owner", "table_name", "signature", "materialized_at", "last_attempted_at", "last_error" from "tra_contribution_materializations" where "tra_contribution_materializations"."graph_id" = ?
select "graph_id", "logical_name", "owner", "table_name", "signature", "materialized_at", "last_attempted_at", "last_error" from "tra_contribution_materializations" where "tra_contribution_materializations"."graph_id" = ?
select "graph_id", "logical_name", "owner", "table_name", "signature", "materialized_at", "last_attempted_at", "last_error" from "tra_contribution_materializations" where "tra_contribution_materializations"."graph_id" = ?
select "graph_id", "logical_name", "owner", "table_name", "signature", "materialized_at", "last_attempted_at", "last_error" from "tra_contribution_materializations" where "tra_contribution_materializations"."graph_id" = ?
select "graph_id", "logical_name", "owner", "table_name", "signature", "materialized_at", "last_attempted_at", "last_error" from "tra_contribution_materializations" where "tra_contribution_materializations"."graph_id" = ?
### ensureIdentityTables: fulfilled
SELECT name AS table_name FROM sqlite_master WHERE type IN ('table', 'view') AND name = ?
SELECT name AS table_name FROM sqlite_master WHERE type IN ('table', 'view') AND name = ?
SELECT name AS table_name FROM sqlite_master WHERE type IN ('table', 'view') AND name = ?
SELECT name AS table_name FROM sqlite_master WHERE type IN ('table', 'view') AND name = ?
SELECT name AS table_name FROM sqlite_master WHERE type IN ('table', 'view') AND name = ?
SELECT name AS table_name FROM sqlite_master WHERE type IN ('table', 'view') AND name = ?
CREATE TABLE IF NOT EXISTS "tra_identity_assertions" ( "graph_id" TEXT NOT NULL, "id" TEXT NOT NULL, "rel" TEXT NOT NULL, "a_kind" TEXT NOT NULL, "a_id" TEXT NOT NULL, "b_kind" TEXT NOT NULL, "b_id" TEXT NOT NULL, "valid_from" TEXT NOT NULL, "valid_to" TEXT, "created_at" TEXT NOT NULL, "updated_at" TEXT NOT NULL, "deleted_at" TEXT, "ended_by_kind" TEXT, "ended_by_id" TEXT, PRIMARY KEY ("graph_id", "id"), CONSTRAINT "tra_identity_assertions_ended_by_check" CHECK ((ended_by_kind IS NULL) = (ended_by_id IS NULL) AND (ended_by_kind IS NULL OR (valid_to IS NOT NULL AND ((ended_by_kind = a_kind AND ended_by_id = a_id) OR (ended_by_kind = b_kind AND ended_by_id = b_id))))) );
CREATE INDEX IF NOT EXISTS "tra_identity_assertions_a_idx" ON "tra_identity_assertions" ("graph_id", "a_kind", "a_id", "valid_to");
CREATE INDEX IF NOT EXISTS "tra_identity_assertions_b_idx" ON "tra_identity_assertions" ("graph_id", "b_kind", "b_id", "valid_to");
CREATE UNIQUE INDEX IF NOT EXISTS "tra_identity_assertions_current_pair_idx" ON "tra_identity_assertions" ("graph_id", "rel", "a_kind", "a_id", "b_kind", "b_id") WHERE "valid_to" IS NULL;
CREATE TABLE IF NOT EXISTS "tra_recorded_identity_assertions" ( "history_id" TEXT NOT NULL, "graph_id" TEXT NOT NULL, "id" TEXT NOT NULL, "rel" TEXT NOT NULL, "a_kind" TEXT NOT NULL, "a_id" TEXT NOT NULL, "b_kind" TEXT NOT NULL, "b_id" TEXT NOT NULL, "valid_from" TEXT NOT NULL, "valid_to" TEXT, "created_at" TEXT NOT NULL, "updated_at" TEXT NOT NULL, "deleted_at" TEXT, "ended_by_kind" TEXT, "ended_by_id" TEXT, "recorded_from" INTEGER NOT NULL, "recorded_to" INTEGER NOT NULL, "op" TEXT NOT NULL, "schema_version" INTEGER, "tx_id" TEXT, "meta" TEXT, PRIMARY KEY ("history_id") );
CREATE INDEX IF NOT EXISTS "tra_recorded_identity_assertions_entity_idx" ON "tra_recorded_identity_assertions" ("graph_id", "id", "recorded_from", "recorded_to");
CREATE INDEX IF NOT EXISTS "tra_recorded_identity_assertions_a_idx" ON "tra_recorded_identity_assertions" ("graph_id", "a_kind", "a_id", "recorded_from", "recorded_to");
CREATE INDEX IF NOT EXISTS "tra_recorded_identity_assertions_b_idx" ON "tra_recorded_identity_assertions" ("graph_id", "b_kind", "b_id", "recorded_from", "recorded_to");
CREATE INDEX IF NOT EXISTS "tra_recorded_identity_assertions_since_idx" ON "tra_recorded_identity_assertions" ("graph_id", "recorded_from");
CREATE TABLE IF NOT EXISTS "tra_identity_closure" ( "graph_id" TEXT NOT NULL, "member_kind" TEXT NOT NULL, "member_id" TEXT NOT NULL, "class_kind" TEXT NOT NULL, "class_id" TEXT NOT NULL, PRIMARY KEY ("graph_id", "member_kind", "member_id") );
CREATE INDEX IF NOT EXISTS "tra_identity_closure_class_idx" ON "tra_identity_closure" ("graph_id", "class_kind", "class_id");
CREATE TABLE IF NOT EXISTS "tra_identity_separation" ( "graph_id" TEXT NOT NULL, "class_key_low" TEXT NOT NULL, "class_key_high" TEXT NOT NULL, PRIMARY KEY ("graph_id", "class_key_low", "class_key_high"), CONSTRAINT "tra_identity_separation_ordered_pair_check" CHECK (class_key_low < class_key_high) );
CREATE INDEX IF NOT EXISTS "tra_identity_separation_high_idx" ON "tra_identity_separation" ("graph_id", "class_key_high");
CREATE TABLE IF NOT EXISTS "tra_identity_transitions" ( "graph_id" TEXT NOT NULL, "transition_id" TEXT NOT NULL, "recorded_revision" INTEGER NOT NULL, "recorded_at" TEXT NOT NULL, "valid_at" TEXT NOT NULL, "cause" TEXT NOT NULL, "class_kind" TEXT NOT NULL, "class_id" TEXT NOT NULL, "prior_class_kind" TEXT, "prior_class_id" TEXT, "assertion_ids" TEXT NOT NULL, "decision" TEXT, "tx_id" TEXT, "restored_at" TEXT, PRIMARY KEY ("graph_id", "transition_id") );
CREATE INDEX IF NOT EXISTS "tra_identity_transitions_class_idx" ON "tra_identity_transitions" ("graph_id", "class_kind", "class_id", "recorded_revision");
CREATE INDEX IF NOT EXISTS "tra_identity_transitions_revision_idx" ON "tra_identity_transitions" ("graph_id", "recorded_revision");
CREATE INDEX IF NOT EXISTS "tra_identity_transitions_prior_class_idx" ON "tra_identity_transitions" ("graph_id", "prior_class_kind", "prior_class_id", "recorded_revision");
CREATE TABLE IF NOT EXISTS "tra_identity_transition_retention" ( "graph_id" TEXT NOT NULL, "pruned_before_revision" INTEGER NOT NULL, "pruned_before_recorded_at" TEXT, "restored_pruned_before_revision" INTEGER, "restored_pruned_before_recorded_at" TEXT, PRIMARY KEY ("graph_id") );
### ensureIndexMaterializationsTable: fulfilled
CREATE TABLE IF NOT EXISTS "tra_index_materializations" ( "index_name" TEXT NOT NULL, "graph_id" TEXT NOT NULL, "entity" TEXT NOT NULL, "kind" TEXT NOT NULL, "signature" TEXT NOT NULL, "schema_version" INTEGER NOT NULL, "materialized_at" TEXT, "last_attempted_at" TEXT NOT NULL, "last_error" TEXT, PRIMARY KEY ("index_name") );
### ensureContributionMaterializationsTable: fulfilled
CREATE TABLE IF NOT EXISTS "tra_contribution_materializations" ( "graph_id" TEXT NOT NULL, "logical_name" TEXT NOT NULL, "owner" TEXT NOT NULL, "table_name" TEXT NOT NULL, "signature" TEXT NOT NULL, "materialized_at" TEXT, "last_attempted_at" TEXT NOT NULL, "last_error" TEXT, PRIMARY KEY ("graph_id", "logical_name", "owner", "table_name") );
### ensureKindRemovalsTable: fulfilled
CREATE TABLE IF NOT EXISTS "tra_kind_removals" ( "graph_id" TEXT NOT NULL, "kind_name" TEXT NOT NULL, "entity" TEXT NOT NULL, "schema_version" INTEGER NOT NULL, "removed_at" TEXT, "last_attempted_at" TEXT NOT NULL, "last_error" TEXT, PRIMARY KEY ("graph_id", "kind_name", "entity", "schema_version") );
### ensureReconciliationMarkersTable: fulfilled
CREATE TABLE IF NOT EXISTS "tra_reconciliation_markers" ( "graph_id" TEXT NOT NULL, "reconciled_to_version" INTEGER NOT NULL, PRIMARY KEY ("graph_id") );
### ensureRevisionOriginsTable: fulfilled
CREATE TABLE IF NOT EXISTS "tra_revision_origins" ( "graph_id" TEXT NOT NULL, "origin" TEXT NOT NULL, PRIMARY KEY ("graph_id") );
### ensureRevisionChangesJournal: fulfilled
CREATE TABLE IF NOT EXISTS "tra_revision_changes" ( "entry_id" TEXT NOT NULL, "graph_id" TEXT NOT NULL, "revision" INTEGER NOT NULL, "complete" TEXT NOT NULL, "entity" TEXT NOT NULL, "kind" TEXT NOT NULL, "id" TEXT NOT NULL );
CREATE TRIGGER IF NOT EXISTS "tg_rc_tra_nodes_node_insert" AFTER INSERT ON "tra_nodes" BEGIN INSERT INTO "tra_revision_changes" (entry_id, graph_id, revision, complete, entity, kind, id) SELECT lower(hex(randomblob(16))), NEW.graph_id, COALESCE((SELECT revision FROM "tra_recorded_clock" WHERE graph_id = NEW.graph_id), 0) + 1, 1, 'node', NEW.kind, NEW.id; END
CREATE TRIGGER IF NOT EXISTS "tg_rc_tra_nodes_node_update" AFTER UPDATE ON "tra_nodes" BEGIN INSERT INTO "tra_revision_changes" (entry_id, graph_id, revision, complete, entity, kind, id) SELECT lower(hex(randomblob(16))), NEW.graph_id, COALESCE((SELECT revision FROM "tra_recorded_clock" WHERE graph_id = NEW.graph_id), 0) + 1, 1, 'node', NEW.kind, NEW.id; END
CREATE TRIGGER IF NOT EXISTS "tg_rc_tra_nodes_node_delete" AFTER DELETE ON "tra_nodes" BEGIN INSERT INTO "tra_revision_changes" (entry_id, graph_id, revision, complete, entity, kind, id) SELECT lower(hex(randomblob(16))), OLD.graph_id, COALESCE((SELECT revision FROM "tra_recorded_clock" WHERE graph_id = OLD.graph_id), 0) + 1, 1, 'node', OLD.kind, OLD.id; END
CREATE TRIGGER IF NOT EXISTS "tg_rc_tra_edges_edge_insert" AFTER INSERT ON "tra_edges" BEGIN INSERT INTO "tra_revision_changes" (entry_id, graph_id, revision, complete, entity, kind, id) SELECT lower(hex(randomblob(16))), NEW.graph_id, COALESCE((SELECT revision FROM "tra_recorded_clock" WHERE graph_id = NEW.graph_id), 0) + 1, 1, 'edge', NEW.kind, NEW.id; END
CREATE TRIGGER IF NOT EXISTS "tg_rc_tra_edges_edge_update" AFTER UPDATE ON "tra_edges" BEGIN INSERT INTO "tra_revision_changes" (entry_id, graph_id, revision, complete, entity, kind, id) SELECT lower(hex(randomblob(16))), NEW.graph_id, COALESCE((SELECT revision FROM "tra_recorded_clock" WHERE graph_id = NEW.graph_id), 0) + 1, 1, 'edge', NEW.kind, NEW.id; END
CREATE TRIGGER IF NOT EXISTS "tg_rc_tra_edges_edge_delete" AFTER DELETE ON "tra_edges" BEGIN INSERT INTO "tra_revision_changes" (entry_id, graph_id, revision, complete, entity, kind, id) SELECT lower(hex(randomblob(16))), OLD.graph_id, COALESCE((SELECT revision FROM "tra_recorded_clock" WHERE graph_id = OLD.graph_id), 0) + 1, 1, 'edge', OLD.kind, OLD.id; END
CREATE TRIGGER IF NOT EXISTS "tg_rc_tra_identity_assertions_identity_insert" AFTER INSERT ON "tra_identity_assertions" BEGIN INSERT INTO "tra_revision_changes" (entry_id, graph_id, revision, complete, entity, kind, id) SELECT lower(hex(randomblob(16))), NEW.graph_id, COALESCE((SELECT revision FROM "tra_recorded_clock" WHERE graph_id = NEW.graph_id), 0) + 1, 0, 'identity', '', ''; END
CREATE TRIGGER IF NOT EXISTS "tg_rc_tra_identity_assertions_identity_update" AFTER UPDATE ON "tra_identity_assertions" BEGIN INSERT INTO "tra_revision_changes" (entry_id, graph_id, revision, complete, entity, kind, id) SELECT lower(hex(randomblob(16))), NEW.graph_id, COALESCE((SELECT revision FROM "tra_recorded_clock" WHERE graph_id = NEW.graph_id), 0) + 1, 0, 'identity', '', ''; END
CREATE TRIGGER IF NOT EXISTS "tg_rc_tra_identity_assertions_identity_delete" AFTER DELETE ON "tra_identity_assertions" BEGIN INSERT INTO "tra_revision_changes" (entry_id, graph_id, revision, complete, entity, kind, id) SELECT lower(hex(randomblob(16))), OLD.graph_id, COALESCE((SELECT revision FROM "tra_recorded_clock" WHERE graph_id = OLD.graph_id), 0) + 1, 0, 'identity', '', ''; END
### ensureEdgeMatchIdentityStorage: fulfilled
PRAGMA table_info("tra_edges")
CREATE UNIQUE INDEX IF NOT EXISTS "tra_edges_match_identity_uq" ON "tra_edges" ("graph_id", "kind", "match_identity_name", "match_identity_key");
### ensureRuntimeContributions: fulfilled
select "graph_id", "logical_name", "owner", "table_name", "signature", "materialized_at", "last_attempted_at", "last_error" from "tra_contribution_materializations" where "tra_contribution_materializations"."graph_id" = ?
select "graph_id", "logical_name", "owner", "table_name", "signature", "materialized_at", "last_attempted_at", "last_error" from "tra_contribution_materializations" where "tra_contribution_materializations"."graph_id" = ?
select "graph_id", "logical_name", "owner", "table_name", "signature", "materialized_at", "last_attempted_at", "last_error" from "tra_contribution_materializations" where "tra_contribution_materializations"."graph_id" = ?
select "graph_id", "logical_name", "owner", "table_name", "signature", "materialized_at", "last_attempted_at", "last_error" from "tra_contribution_materializations" where "tra_contribution_materializations"."graph_id" = ?
select "graph_id", "logical_name", "owner", "table_name", "signature", "materialized_at", "last_attempted_at", "last_error" from "tra_contribution_materializations" where "tra_contribution_materializations"."graph_id" = ?
### deleteSchemaVectorSlotContribution: fulfilled
### createVectorIndex: fulfilled
### dropVectorIndex: fulfilled
### executeDdl: fulfilled
CREATE TABLE ra_probe (x INTEGER)
### executeSchemaDdl: fulfilled
CREATE TABLE ra_schema_probe (x INTEGER)
### assertRuntimeContributionsInitialized: fulfilled
select "graph_id", "logical_name", "owner", "table_name", "signature", "materialized_at", "last_attempted_at", "last_error" from "tra_contribution_materializations" where "tra_contribution_materializations"."graph_id" = ?
select "graph_id", "logical_name", "owner", "table_name", "signature", "materialized_at", "last_attempted_at", "last_error" from "tra_contribution_materializations" where "tra_contribution_materializations"."graph_id" = ?
### tableExists: fulfilled
SELECT name AS table_name FROM sqlite_master WHERE type IN ('table', 'view') AND name = ?
### clearGraph: fulfilled
DELETE FROM "tra_fulltext" WHERE "graph_id" = ?
SELECT name AS table_name FROM sqlite_master WHERE type IN ('table', 'view') AND name = ?
DELETE FROM "tra_recorded_identity_assertions" WHERE "tra_recorded_identity_assertions"."graph_id" = ?
SELECT name AS table_name FROM sqlite_master WHERE type IN ('table', 'view') AND name = ?
DELETE FROM "tra_recorded_edges" WHERE "tra_recorded_edges"."graph_id" = ?
SELECT name AS table_name FROM sqlite_master WHERE type IN ('table', 'view') AND name = ?
DELETE FROM "tra_recorded_nodes" WHERE "tra_recorded_nodes"."graph_id" = ?
SELECT name AS table_name FROM sqlite_master WHERE type IN ('table', 'view') AND name = ?
DELETE FROM "tra_recorded_clock" WHERE "tra_recorded_clock"."graph_id" = ?
SELECT name AS table_name FROM sqlite_master WHERE type IN ('table', 'view') AND name = ?
DELETE FROM "tra_identity_transition_retention" WHERE "tra_identity_transition_retention"."graph_id" = ?
SELECT name AS table_name FROM sqlite_master WHERE type IN ('table', 'view') AND name = ?
DELETE FROM "tra_identity_transitions" WHERE "tra_identity_transitions"."graph_id" = ?
SELECT name AS table_name FROM sqlite_master WHERE type IN ('table', 'view') AND name = ?
DELETE FROM "tra_identity_separation" WHERE "tra_identity_separation"."graph_id" = ?
SELECT name AS table_name FROM sqlite_master WHERE type IN ('table', 'view') AND name = ?
DELETE FROM "tra_identity_closure" WHERE "tra_identity_closure"."graph_id" = ?
SELECT name AS table_name FROM sqlite_master WHERE type IN ('table', 'view') AND name = ?
DELETE FROM "tra_identity_assertions" WHERE "tra_identity_assertions"."graph_id" = ?
DELETE FROM "tra_uniques" WHERE "tra_uniques"."graph_id" = ?
SELECT name AS table_name FROM sqlite_master WHERE type IN ('table', 'view') AND name = ?
DELETE FROM "tra_edge_claims" WHERE "tra_edge_claims"."graph_id" = ?
DELETE FROM "tra_nodes" WHERE "tra_nodes"."graph_id" = ?
DELETE FROM "tra_edges" WHERE "tra_edges"."graph_id" = ?
SELECT name AS table_name FROM sqlite_master WHERE type IN ('table', 'view') AND name = ?
DELETE FROM "tra_revision_changes" WHERE "tra_revision_changes"."graph_id" = ?
DELETE FROM "tra_index_materializations" WHERE "tra_index_materializations"."graph_id" = ?
DELETE FROM "tra_kind_removals" WHERE "tra_kind_removals"."graph_id" = ?
DELETE FROM "tra_reconciliation_markers" WHERE "tra_reconciliation_markers"."graph_id" = ?
SELECT name AS table_name FROM sqlite_master WHERE type IN ('table', 'view') AND name = ?
DELETE FROM "tra_contribution_materializations" WHERE "tra_contribution_materializations"."graph_id" = ?
DELETE FROM "tra_schema_versions" WHERE "tra_schema_versions"."graph_id" = ?
SELECT name AS table_name FROM sqlite_master WHERE type IN ('table', 'view') AND name = ?
DELETE FROM "tra_revision_origins" WHERE "tra_revision_origins"."graph_id" = ?
SELECT name AS table_name FROM sqlite_master WHERE type IN ('table', 'view') AND name = ?
DELETE FROM "tra_recorded_anchors" WHERE "tra_recorded_anchors"."graph_id" = ?
SELECT name AS table_name FROM sqlite_master WHERE type IN ('table', 'view') AND name = ?
DELETE FROM "tra_store_operations" WHERE "tra_store_operations"."graph_id" = ?
### clearGraphPreservingContributionMaterializations: fulfilled
DELETE FROM "tra_fulltext" WHERE "graph_id" = ?
SELECT name AS table_name FROM sqlite_master WHERE type IN ('table', 'view') AND name = ?
DELETE FROM "tra_recorded_identity_assertions" WHERE "tra_recorded_identity_assertions"."graph_id" = ?
SELECT name AS table_name FROM sqlite_master WHERE type IN ('table', 'view') AND name = ?
DELETE FROM "tra_recorded_edges" WHERE "tra_recorded_edges"."graph_id" = ?
SELECT name AS table_name FROM sqlite_master WHERE type IN ('table', 'view') AND name = ?
DELETE FROM "tra_recorded_nodes" WHERE "tra_recorded_nodes"."graph_id" = ?
SELECT name AS table_name FROM sqlite_master WHERE type IN ('table', 'view') AND name = ?
DELETE FROM "tra_recorded_clock" WHERE "tra_recorded_clock"."graph_id" = ?
SELECT name AS table_name FROM sqlite_master WHERE type IN ('table', 'view') AND name = ?
DELETE FROM "tra_identity_transition_retention" WHERE "tra_identity_transition_retention"."graph_id" = ?
SELECT name AS table_name FROM sqlite_master WHERE type IN ('table', 'view') AND name = ?
DELETE FROM "tra_identity_transitions" WHERE "tra_identity_transitions"."graph_id" = ?
SELECT name AS table_name FROM sqlite_master WHERE type IN ('table', 'view') AND name = ?
DELETE FROM "tra_identity_separation" WHERE "tra_identity_separation"."graph_id" = ?
SELECT name AS table_name FROM sqlite_master WHERE type IN ('table', 'view') AND name = ?
DELETE FROM "tra_identity_closure" WHERE "tra_identity_closure"."graph_id" = ?
SELECT name AS table_name FROM sqlite_master WHERE type IN ('table', 'view') AND name = ?
DELETE FROM "tra_identity_assertions" WHERE "tra_identity_assertions"."graph_id" = ?
DELETE FROM "tra_uniques" WHERE "tra_uniques"."graph_id" = ?
SELECT name AS table_name FROM sqlite_master WHERE type IN ('table', 'view') AND name = ?
DELETE FROM "tra_edge_claims" WHERE "tra_edge_claims"."graph_id" = ?
DELETE FROM "tra_nodes" WHERE "tra_nodes"."graph_id" = ?
DELETE FROM "tra_edges" WHERE "tra_edges"."graph_id" = ?
SELECT name AS table_name FROM sqlite_master WHERE type IN ('table', 'view') AND name = ?
DELETE FROM "tra_revision_changes" WHERE "tra_revision_changes"."graph_id" = ?
DELETE FROM "tra_index_materializations" WHERE "tra_index_materializations"."graph_id" = ?
DELETE FROM "tra_kind_removals" WHERE "tra_kind_removals"."graph_id" = ?
DELETE FROM "tra_reconciliation_markers" WHERE "tra_reconciliation_markers"."graph_id" = ?
DELETE FROM "tra_schema_versions" WHERE "tra_schema_versions"."graph_id" = ?
SELECT name AS table_name FROM sqlite_master WHERE type IN ('table', 'view') AND name = ?
DELETE FROM "tra_revision_origins" WHERE "tra_revision_origins"."graph_id" = ?
SELECT name AS table_name FROM sqlite_master WHERE type IN ('table', 'view') AND name = ?
DELETE FROM "tra_recorded_anchors" WHERE "tra_recorded_anchors"."graph_id" = ?
SELECT name AS table_name FROM sqlite_master WHERE type IN ('table', 'view') AND name = ?
DELETE FROM "tra_store_operations" WHERE "tra_store_operations"."graph_id" = ?
