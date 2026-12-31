### adoptTransaction: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
### transaction: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
savepoint "s0"
### transactionWithNative: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
savepoint "s0"
### schemaWriteTransaction: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
savepoint "s0"
SELECT pg_advisory_xact_lock(hashtext($1)), current_setting('transaction_isolation') AS transaction_isolation
SELECT "tra_schema_versions"."version" FROM "tra_schema_versions" WHERE "tra_schema_versions"."graph_id" = $1 AND "tra_schema_versions"."is_active" = TRUE FOR UPDATE
### adoptSchemaWriteTransaction: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
SAVEPOINT typegraph_schema_adoption_probe
RELEASE SAVEPOINT typegraph_schema_adoption_probe
SELECT c.relname AS table_name FROM pg_catalog.pg_class AS c WHERE c.relname = $1 AND c.relkind IN ('r', 'p', 'v', 'm', 'f') AND pg_catalog.pg_table_is_visible(c.oid) LIMIT 1
SELECT c.relname AS table_name FROM pg_catalog.pg_class AS c WHERE c.relname = $1 AND c.relkind IN ('r', 'p', 'v', 'm', 'f') AND pg_catalog.pg_table_is_visible(c.oid) LIMIT 1
select "version" from "tra_base_schema_versions" where "tra_base_schema_versions"."installation" = $1
SELECT current_setting('lock_timeout') AS value, current_setting('transaction_isolation') AS transaction_isolation
SELECT set_config($1, $2, true)
SELECT pg_advisory_xact_lock(hashtext($1))
SELECT set_config($1, $2, true)
SELECT "tra_schema_versions"."version" FROM "tra_schema_versions" WHERE "tra_schema_versions"."graph_id" = $1 AND "tra_schema_versions"."is_active" = TRUE FOR UPDATE
SELECT set_config($1, $2, true)
SELECT * FROM "tra_schema_versions" WHERE "tra_schema_versions"."graph_id" = $1 AND "tra_schema_versions"."is_active" = TRUE
### getNode: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
SELECT * FROM "tra_nodes" WHERE "tra_nodes"."graph_id" = $1 AND "tra_nodes"."kind" = $2 AND "tra_nodes"."id" = $3
### getNodes: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
SELECT * FROM "tra_nodes" WHERE "tra_nodes"."graph_id" = $1 AND "tra_nodes"."kind" = $2 AND "tra_nodes"."id" = ANY($3::text[])
### lockNodes: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
SELECT * FROM "tra_nodes" WHERE "tra_nodes"."graph_id" = $1 AND "tra_nodes"."kind" = $2 AND "tra_nodes"."id" IN ($3) ORDER BY "id" COLLATE "C" FOR KEY SHARE
### findNodesByKind: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
SELECT * FROM "tra_nodes" WHERE "tra_nodes"."graph_id" = $1 AND "tra_nodes"."kind" = $2 AND "tra_nodes"."deleted_at" IS NULL ORDER BY "tra_nodes"."created_at" DESC, "tra_nodes"."id" DESC
### findNodesAcrossKinds: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
SELECT * FROM "tra_nodes" WHERE "tra_nodes"."graph_id" = $1 AND "tra_nodes"."kind" IN ($2, $3) AND "tra_nodes"."deleted_at" IS NULL ORDER BY "tra_nodes"."kind" ASC, "tra_nodes"."id" ASC LIMIT $4
### countNodesByKind: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
SELECT COUNT(*) as count FROM "tra_nodes" WHERE "tra_nodes"."graph_id" = $1 AND "tra_nodes"."kind" = $2 AND "tra_nodes"."deleted_at" IS NULL
### getEdge: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
SELECT * FROM "tra_edges" WHERE "tra_edges"."graph_id" = $1 AND "tra_edges"."id" = $2
### getEdges: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
SELECT * FROM "tra_edges" WHERE "tra_edges"."graph_id" = $1 AND "tra_edges"."id" = ANY($2::text[])
### lockEdges: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
SELECT * FROM "tra_edges" WHERE "tra_edges"."graph_id" = $1 AND "tra_edges"."id" = ANY($2::text[]) ORDER BY "id" COLLATE "C" FOR NO KEY UPDATE
### countEdgesAtEndpoint: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
SELECT COUNT(*) as count FROM "tra_edges" WHERE "tra_edges"."graph_id" = $1 AND "tra_edges"."kind" = $2 AND "tra_edges"."from_kind" = $3 AND "tra_edges"."from_id" = $4 AND "tra_edges"."deleted_at" IS NULL
### countEdgesByKind: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
SELECT COUNT(*) as count FROM "tra_edges" WHERE "tra_edges"."graph_id" = $1 AND "tra_edges"."kind" = $2 AND "tra_edges"."deleted_at" IS NULL
### edgeExistsBetween: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
SELECT 1 FROM "tra_edges" WHERE "tra_edges"."graph_id" = $1 AND "tra_edges"."kind" = $2 AND "tra_edges"."from_kind" = $3 AND "tra_edges"."from_id" = $4 AND "tra_edges"."to_kind" = $5 AND "tra_edges"."to_id" = $6 AND "tra_edges"."deleted_at" IS NULL LIMIT 1
### findEdgesConnectedTo: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
SELECT * FROM "tra_edges" WHERE "tra_edges"."graph_id" = $1 AND "tra_edges"."deleted_at" IS NULL AND "tra_edges"."from_kind" = $2 AND "tra_edges"."from_id" = $3 UNION ALL SELECT * FROM "tra_edges" WHERE "tra_edges"."graph_id" = $4 AND "tra_edges"."deleted_at" IS NULL AND "tra_edges"."to_kind" = $5 AND "tra_edges"."to_id" = $6 AND NOT ( "tra_edges"."from_kind" = $7 AND "tra_edges"."from_id" = $8 )
### findEdgesConnectedToNodes: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
SELECT * FROM "tra_edges" WHERE "tra_edges"."graph_id" = $1 AND ( ("tra_edges"."from_kind" = $2 AND "tra_edges"."from_id" IN ($3)) OR ("tra_edges"."to_kind" = $4 AND "tra_edges"."to_id" IN ($5)) ) AND "tra_edges"."deleted_at" IS NULL
### findEdgesByKind: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
SELECT * FROM "tra_edges" WHERE "tra_edges"."graph_id" = $1 AND "tra_edges"."kind" = $2 AND "tra_edges"."deleted_at" IS NULL ORDER BY "tra_edges"."created_at" DESC, "tra_edges"."id" DESC
### findActiveEdgesBySourceV1: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
SELECT * FROM "tra_edges" WHERE "tra_edges"."graph_id" = $1 AND "tra_edges"."kind" = $2 AND "tra_edges"."from_kind" = $3 AND "tra_edges"."from_id" = $4 AND "tra_edges"."deleted_at" IS NULL AND "tra_edges"."valid_to" IS NULL ORDER BY "tra_edges"."id" ASC
### findEdgesByMatchIdentity: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
SELECT * FROM "tra_edges" WHERE "tra_edges"."graph_id" = $1 AND ( ( "tra_edges"."kind" = $2 AND "tra_edges"."match_identity_name" = $3 AND "tra_edges"."match_identity_key" = $4 ) ) ORDER BY "tra_edges"."id" ASC
### findEdgesAcrossKinds: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
SELECT * FROM "tra_edges" WHERE "tra_edges"."graph_id" = $1 AND "tra_edges"."kind" IN ($2, $3) AND "tra_edges"."deleted_at" IS NULL ORDER BY "tra_edges"."kind" ASC, "tra_edges"."id" ASC LIMIT $4
### findEdgesByEndpointSet: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
SELECT * FROM "tra_edges" WHERE "tra_edges"."graph_id" = $1 AND "tra_edges"."kind" = $2 AND "tra_edges"."deleted_at" IS NULL AND "tra_edges"."from_kind" = $3 AND "tra_edges"."from_id" IN ($4) ORDER BY "tra_edges"."created_at" DESC, "tra_edges"."id" DESC
### findEdgesByHeterogeneousEndpointSet: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
WITH requested_endpoints(endpoint_kind, endpoint_id, opposite_kind, opposite_id) AS ( VALUES ($1, $2, NULL, NULL) ) SELECT "tra_edges".* FROM "tra_edges" INNER JOIN requested_endpoints ON "tra_edges"."from_kind" = requested_endpoints."endpoint_kind" AND "tra_edges"."from_id" = requested_endpoints."endpoint_id" WHERE "tra_edges"."graph_id" = $3 AND "tra_edges"."kind" IN ($4) AND "tra_edges"."deleted_at" IS NULL ORDER BY "tra_edges"."created_at" DESC, "tra_edges"."id" DESC
### checkUnique: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
SELECT * FROM "tra_uniques" WHERE "tra_uniques"."graph_id" = $1 AND "tra_uniques"."node_kind" = $2 AND "tra_uniques"."constraint_name" = $3 AND "tra_uniques"."key" = $4 AND "tra_uniques"."deleted_at" IS NULL
### checkUniqueBatch: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
SELECT * FROM "tra_uniques" WHERE "tra_uniques"."graph_id" = $1 AND "tra_uniques"."node_kind" = $2 AND "tra_uniques"."constraint_name" = $3 AND "tra_uniques"."key" IN ($4) AND "tra_uniques"."deleted_at" IS NULL
### findUniqueHolders: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
SELECT "tra_uniques"."node_kind" AS "claim_node_kind", "tra_uniques"."key" AS "claim_key", "tra_uniques"."node_id" AS "claim_node_id", "tra_uniques"."concrete_kind" AS "claim_concrete_kind", "tra_uniques"."deleted_at" AS "claim_deleted_at", "tra_nodes".* FROM "tra_uniques" LEFT JOIN "tra_nodes" ON "tra_nodes"."graph_id" = "tra_uniques"."graph_id" AND "tra_nodes"."kind" = "tra_uniques"."concrete_kind" AND "tra_nodes"."id" = "tra_uniques"."node_id" WHERE "tra_uniques"."graph_id" = $1 AND "tra_uniques"."node_kind" IN ($2) AND "tra_uniques"."constraint_name" = $3 AND "tra_uniques"."key" IN ($4) AND "tra_uniques"."deleted_at" IS NULL
### vectorSearch: rejected Error
SET LOCAL typegraph.transaction_marker = '<hex>'
SELECT "tg_vec_<graph>_raperson_embe_5a44675c"."node_id" AS node_id, (1 - (("tg_vec_<graph>_raperson_embe_5a44675c"."embedding" <=> $1::vector))) AS score FROM "tg_vec_<graph>_raperson_embe_5a44675c" WHERE "tg_vec_<graph>_raperson_embe_5a44675c"."graph_id" = $2 AND "tg_vec_<graph>_raperson_embe_5a44675c"."node_id" IN ( SELECT "id" AS node_id FROM "tra_nodes" WHERE "graph_id" = $3 AND "kind" = $4 AND "deleted_at" IS NULL AND ("valid_from" IS NULL OR "valid_from" <= $5) AND ("valid_to" IS NULL OR "valid_to" > $6) ) AND ("tg_vec_<graph>_raperson_embe_5a44675c"."embedding" <=> $7::vector) < 3 ORDER BY ("tg_vec_<graph>_raperson_embe_5a44675c"."embedding" <=> $8::vector) ASC NULLS LAST, "tg_vec_<graph>_raperson_embe_5a44675c"."node_id" COLLATE "C" ASC LIMIT $9
### fulltextSearch: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
select "graph_id", "logical_name", "owner", "table_name", "signature", "materialized_at", "last_attempted_at", "last_error" from "tra_contribution_materializations" where "tra_contribution_materializations"."graph_id" = $1
select "graph_id", "logical_name", "owner", "table_name", "signature", "materialized_at", "last_attempted_at", "last_error" from "tra_contribution_materializations" where "tra_contribution_materializations"."graph_id" = $1
SELECT "node_id" AS node_id, ts_rank_cd("tra_fulltext"."tsv", websearch_to_tsquery("language", $1)) AS score, NULL AS snippet FROM "tra_fulltext" WHERE "tra_fulltext"."tsv" @@ websearch_to_tsquery("language", $2) AND "graph_id" = $3 AND "node_kind" = $4 AND "node_id" IN (SELECT "tra_nodes"."id" AS node_id FROM "tra_nodes" WHERE "tra_nodes"."graph_id" = $5 AND "tra_nodes"."kind" = $6 AND "tra_nodes"."deleted_at" IS NULL AND ("tra_nodes"."valid_from" IS NULL OR "tra_nodes"."valid_from" <= $7) AND ("tra_nodes"."valid_to" IS NULL OR "tra_nodes"."valid_to" > $8)) ORDER BY ts_rank_cd("tra_fulltext"."tsv", websearch_to_tsquery("language", $9)) DESC, "node_id" COLLATE "C" ASC LIMIT $10
### hybridSearch: rejected RangeError
SET LOCAL typegraph.transaction_marker = '<hex>'
### getActiveSchema: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
SELECT * FROM "tra_schema_versions" WHERE "tra_schema_versions"."graph_id" = $1 AND "tra_schema_versions"."is_active" = TRUE
### getSchemaVersion: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
SELECT * FROM "tra_schema_versions" WHERE "tra_schema_versions"."graph_id" = $1 AND "tra_schema_versions"."version" = $2
### getIndexMaterialization: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
select "index_name", "graph_id", "entity", "kind", "signature", "schema_version", "materialized_at", "last_attempted_at", "last_error", "building_since", "claim_token" from "tra_index_materializations" where "tra_index_materializations"."index_name" = $1
### getIndexMaterializations: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
select "index_name", "graph_id", "entity", "kind", "signature", "schema_version", "materialized_at", "last_attempted_at", "last_error", "building_since", "claim_token" from "tra_index_materializations" where "tra_index_materializations"."index_name" in ($1)
### getContributionMaterialization: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
select "graph_id", "logical_name", "owner", "table_name", "signature", "materialized_at", "last_attempted_at", "last_error" from "tra_contribution_materializations" where ("tra_contribution_materializations"."graph_id" = $1 and "tra_contribution_materializations"."logical_name" = $2 and "tra_contribution_materializations"."owner" = $3 and "tra_contribution_materializations"."table_name" = $4)
### getReconciliationMarker: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
select "graph_id", "reconciled_to_version" from "tra_reconciliation_markers" where "tra_reconciliation_markers"."graph_id" = $1
### getAllKindRemovals: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
select "graph_id", "kind_name", "entity", "schema_version", "removed_at", "last_attempted_at", "last_error" from "tra_kind_removals" where "tra_kind_removals"."graph_id" = $1
### getPendingKindRemovals: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
select "graph_id", "kind_name", "entity", "schema_version", "removed_at", "last_attempted_at", "last_error" from "tra_kind_removals" where ("tra_kind_removals"."graph_id" = $1 and "tra_kind_removals"."removed_at" is null)
### probeContributions: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
select "graph_id", "logical_name", "owner", "table_name", "signature", "materialized_at", "last_attempted_at", "last_error" from "tra_contribution_materializations" where "tra_contribution_materializations"."graph_id" = $1
select "graph_id", "logical_name", "owner", "table_name", "signature", "materialized_at", "last_attempted_at", "last_error" from "tra_contribution_materializations" where "tra_contribution_materializations"."graph_id" = $1
SELECT c.relname AS table_name FROM pg_catalog.pg_class AS c WHERE c.relname = $1 AND c.relkind IN ('r', 'p', 'v', 'm', 'f') AND pg_catalog.pg_table_is_visible(c.oid) LIMIT 1
### verifyContributions: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
select "graph_id", "logical_name", "owner", "table_name", "signature", "materialized_at", "last_attempted_at", "last_error" from "tra_contribution_materializations" where "tra_contribution_materializations"."graph_id" = $1
select "graph_id", "logical_name", "owner", "table_name", "signature", "materialized_at", "last_attempted_at", "last_error" from "tra_contribution_materializations" where "tra_contribution_materializations"."graph_id" = $1
SELECT c.relname AS table_name FROM pg_catalog.pg_class AS c WHERE c.relname = $1 AND c.relkind IN ('r', 'p', 'v', 'm', 'f') AND pg_catalog.pg_table_is_visible(c.oid) LIMIT 1
### readConstraintFenceViolations: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
SELECT "node_kind" as node_kind, "constraint_name" as constraint_name, "key" as key, "concrete_kind" as concrete_kind, "node_id" as node_id FROM "tra_uniques" WHERE "tra_uniques"."graph_id" = $1 AND "tra_uniques"."constraint_name" IN ($2) AND "tra_uniques"."deleted_at" IS NULL AND EXISTS ( SELECT 1 FROM "tra_uniques" AS "peer" WHERE "peer"."graph_id" = "tra_uniques"."graph_id" AND "peer"."constraint_name" = "tra_uniques"."constraint_name" AND "peer"."key" = "tra_uniques"."key" AND "peer"."deleted_at" IS NULL AND "peer"."node_kind" <> "tra_uniques"."node_kind" )
### revisionChangesJournalReady: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
SELECT to_regclass($1) IS NOT NULL AND NOT EXISTS ( SELECT 1 FROM (VALUES ($2, $3, $4), ($5, $6, $7), ($8, $9, $10)) AS expected(relation_name, trigger_name, entity) WHERE NOT EXISTS ( SELECT 1 FROM pg_trigger AS trigger WHERE trigger.tgrelid = to_regclass(expected.relation_name) AND trigger.tgname = expected.trigger_name AND trigger.tgenabled IN ('O', 'A') AND (trigger.tgtype & 31) = 29 AND trigger.tgfoid = to_regprocedure($11) AND trigger.tgargs = convert_to($12, 'UTF8') || decode('00', 'hex') || convert_to($13, 'UTF8') || decode('00', 'hex') || convert_to(expected.entity, 'UTF8') || decode('00', 'hex') ) ) AS ready
### catalog.tableExists: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
SELECT c.relname AS table_name FROM pg_catalog.pg_class AS c WHERE c.relname = $1 AND c.relkind IN ('r', 'p', 'v', 'm', 'f') AND pg_catalog.pg_table_is_visible(c.oid) LIMIT 1
### catalog.tablesExist: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
SELECT c.relname AS name FROM pg_class c WHERE c.relname IN ($1) AND c.relkind IN ('r', 'p') AND pg_catalog.pg_table_is_visible(c.oid)
### catalog.indexStates: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
SELECT c.relname AS name, i.indisvalid AS valid FROM pg_class c JOIN pg_index i ON i.indexrelid = c.oid WHERE c.relname IN ($1) AND pg_catalog.pg_table_is_visible(c.oid)
### catalog.columnTypes: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
SELECT column_name AS name, data_type AS type FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = $1
### catalog.dropInvalidIndex: rejected ConfigurationError CONFIGURATION_ERROR
SET LOCAL typegraph.transaction_marker = '<hex>'
### execute: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
SELECT 1 AS one
### executeStatement: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
SELECT 1 AS one
### executeTemporaryStatement: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
CREATE TEMPORARY TABLE IF NOT EXISTS ra_temporary (x INTEGER)
### insertNode: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
INSERT INTO "tra_nodes" ("graph_id", "kind", "id", "props", "version", "valid_from", "valid_to", "created_at", "updated_at") VALUES ( $1, $2, $3, $4, 1, $5, NULL, $6, $7 ) RETURNING *
### insertNodeIfAbsent: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
INSERT INTO "tra_nodes" ("graph_id", "kind", "id", "props", "version", "valid_from", "valid_to", "created_at", "updated_at") VALUES ( $1, $2, $3, $4, 1, $5, NULL, $6, $7 ) ON CONFLICT ("graph_id", "kind", "id") DO NOTHING RETURNING *
### insertNodeIfAbsentWithSchemaFence: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
INSERT INTO "tra_nodes" ("graph_id", "kind", "id", "props", "version", "valid_from", "valid_to", "created_at", "updated_at") SELECT $1, $2, $3, $4, 1, $5, NULL, $6, $7 FROM ( SELECT "tra_schema_versions"."version" FROM "tra_schema_versions" WHERE "tra_schema_versions"."graph_id" = $8 AND "tra_schema_versions"."version" = $9 AND "tra_schema_versions"."is_active" = TRUE FOR SHARE ) AS "schema_fence" WHERE TRUE ON CONFLICT ("graph_id", "kind", "id") DO NOTHING RETURNING *
### insertNodeWithSchemaFence: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
INSERT INTO "tra_nodes" ("graph_id", "kind", "id", "props", "version", "valid_from", "valid_to", "created_at", "updated_at") SELECT $1, $2, $3, $4, 1, $5, NULL, $6, $7 FROM ( SELECT "tra_schema_versions"."version" FROM "tra_schema_versions" WHERE "tra_schema_versions"."graph_id" = $8 AND "tra_schema_versions"."version" = $9 AND "tra_schema_versions"."is_active" = TRUE FOR SHARE ) AS "schema_fence" RETURNING *
### insertNodeNoReturn: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
INSERT INTO "tra_nodes" ("graph_id", "kind", "id", "props", "version", "valid_from", "valid_to", "created_at", "updated_at") VALUES ( $1, $2, $3, $4, 1, $5, NULL, $6, $7 )
### insertNodesBatch: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
INSERT INTO "tra_nodes" ("graph_id", "kind", "id", "props", "version", "valid_from", "valid_to", "created_at", "updated_at") SELECT "graph_id", "kind", "id", "props", "version", "valid_from", "valid_to", "created_at", "updated_at" FROM json_populate_recordset((SELECT stored FROM "tra_nodes" AS stored WHERE FALSE), $1::json)
### insertNodesBatchReturning: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
INSERT INTO "tra_nodes" ("graph_id", "kind", "id", "props", "version", "valid_from", "valid_to", "created_at", "updated_at") SELECT "graph_id", "kind", "id", "props", "version", "valid_from", "valid_to", "created_at", "updated_at" FROM json_populate_recordset((SELECT stored FROM "tra_nodes" AS stored WHERE FALSE), $1::json) RETURNING *
### updateNode: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
UPDATE "tra_nodes" SET "props" = $1, "updated_at" = $2 WHERE "tra_nodes"."graph_id" = $3 AND "tra_nodes"."kind" = $4 AND "tra_nodes"."id" = $5 AND "tra_nodes"."deleted_at" IS NULL RETURNING *
### upsertHeterogeneousNodes: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
WITH "schema_fence" AS ( SELECT 1 FROM "tra_schema_versions" WHERE graph_id = $1 AND version = $2 AND is_active = TRUE FOR SHARE ), "input_rows" (graph_id, kind, id, create_props, update_props, ord) AS ( VALUES ($3, $4, $5, $6, $7, $8) ), "upserted" AS ( INSERT INTO "tra_nodes" AS "target" (graph_id, kind, id, props, version, valid_from, valid_to, created_at, updated_at) SELECT graph_id, kind, id, create_props::jsonb, 1, $9, NULL, $10, $11 FROM "input_rows" CROSS JOIN "schema_fence" ON CONFLICT (graph_id, kind, id) DO UPDATE SET props = CASE WHEN "target".deleted_at IS NULL THEN "target".props || ( SELECT update_props::jsonb FROM "input_rows" WHERE graph_id = "target".graph_id AND kind = "target".kind AND id = "target".id ) ELSE EXCLUDED.props END, version = "target".version + 1, valid_from = CASE WHEN "target".deleted_at IS NULL THEN "target".valid_from ELSE EXCLUDED.valid_from END, valid_to = CASE WHEN "target".deleted_at IS NULL THEN "target".valid_to ELSE EXCLUDED.valid_to END, deleted_at = NULL, updated_at = EXCLUDED.updated_at RETURNING * ) SELECT "upserted".* FROM "upserted" JOIN "input_rows" USING (graph_id, kind, id) ORDER BY "input_rows".ord
### updateResolvedNodesBatch: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
WITH "expected_updates" ("graph_id", "kind", "id", "props", "expected_version", "expected_props") AS MATERIALIZED ( SELECT CAST($1 AS text), CAST($2 AS text), "column1", "column2", "column3", "column4" FROM (VALUES (CAST($3 AS text), CAST($4 AS jsonb), CAST($5 AS integer), CAST($6 AS jsonb))) AS "given" ) , "eligible_updates" ("id") AS ( SELECT "tra_nodes"."id" FROM "tra_nodes" JOIN "expected_updates" ON "tra_nodes"."graph_id" = "expected_updates"."graph_id" AND "tra_nodes"."kind" = "expected_updates"."kind" AND "tra_nodes"."id" = "expected_updates"."id" AND "tra_nodes"."version" = "expected_updates"."expected_version" AND "tra_nodes"."props" = "expected_updates"."expected_props" WHERE "tra_nodes"."deleted_at" IS NULL ORDER BY "tra_nodes"."id" FOR NO KEY UPDATE ) UPDATE "tra_nodes" SET "props" = "expected_updates"."props", "updated_at" = $7, "version" = "tra_nodes"."version" + 1 FROM "expected_updates" WHERE "tra_nodes"."graph_id" = "expected_updates"."graph_id" AND "tra_nodes"."kind" = "expected_updates"."kind" AND "tra_nodes"."id" = "expected_updates"."id" AND "tra_nodes"."deleted_at" IS NULL AND "tra_nodes"."version" = "expected_updates"."expected_version" AND "tra_nodes"."props" = "expected_updates"."expected_props" AND (SELECT COUNT(*) FROM "eligible_updates") = $8 RETURNING "tra_nodes"."graph_id", "tra_nodes"."kind", "tra_nodes"."id", "tra_nodes"."props", "tra_nodes"."version", "tra_nodes"."valid_from", "tra_nodes"."valid_to", "tra_nodes"."created_at", "tra_nodes"."updated_at", "tra_nodes"."deleted_at"
### compareAndSetNode: rejected ConfigurationError CONFIGURATION_ERROR
SET LOCAL typegraph.transaction_marker = '<hex>'
### updateNodeSet: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
WITH "tg_set_keys" AS NOT MATERIALIZED ( SELECT DISTINCT CAST($1 AS TEXT) AS "tg_set_key_graph_id", CAST($2 AS TEXT) AS "tg_set_key_kind", tg_set_candidates."id" COLLATE "default" AS "tg_set_key_id" FROM (SELECT 't1' AS id) AS tg_set_candidates ) UPDATE "tra_nodes" SET "props" = "props" || $3::jsonb, "updated_at" = $4, "version" = "version" + 1 WHERE "tra_nodes"."deleted_at" IS NULL AND ("tra_nodes"."graph_id", "tra_nodes"."kind", "tra_nodes"."id", "tra_nodes"."version") IN ( SELECT "tg_set_selected"."graph_id", "tg_set_selected"."kind", "tg_set_selected"."id", "tg_set_selected"."version" FROM "tg_set_keys" JOIN "tra_nodes" AS "tg_set_selected" ON "tg_set_selected"."graph_id" = "tg_set_keys"."tg_set_key_graph_id" AND "tg_set_selected"."kind" = "tg_set_keys"."tg_set_key_kind" AND "tg_set_selected"."id" = "tg_set_keys"."tg_set_key_id" ) RETURNING *
### deleteNode: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
UPDATE "tra_nodes" SET "deleted_at" = $1 WHERE "tra_nodes"."graph_id" = $2 AND "tra_nodes"."kind" = $3 AND "tra_nodes"."id" = $4 AND "tra_nodes"."deleted_at" IS NULL
### hardDeleteNode: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
select "graph_id", "logical_name", "owner", "table_name", "signature", "materialized_at", "last_attempted_at", "last_error" from "tra_contribution_materializations" where "tra_contribution_materializations"."graph_id" = $1
select "graph_id", "logical_name", "owner", "table_name", "signature", "materialized_at", "last_attempted_at", "last_error" from "tra_contribution_materializations" where "tra_contribution_materializations"."graph_id" = $1
DELETE FROM "tra_uniques" WHERE "tra_uniques"."graph_id" = $1 AND "tra_uniques"."concrete_kind" = $2 AND "tra_uniques"."node_id" IN ($3)
DELETE FROM "tra_fulltext" WHERE "graph_id" = $1 AND "node_kind" = $2 AND "node_id" = $3
WITH "tg_locked_edges" AS ( SELECT "tra_edges"."graph_id", "tra_edges"."id" FROM "tra_edges" WHERE ( ("tra_edges"."graph_id" = $1 AND "tra_edges"."from_kind" = $2 AND "tra_edges"."from_id" = $3) OR ("tra_edges"."graph_id" = $4 AND "tra_edges"."to_kind" = $5 AND "tra_edges"."to_id" = $6) ) ORDER BY "id" COLLATE "C" FOR UPDATE ) DELETE FROM "tra_edges" WHERE ("tra_edges"."graph_id", "tra_edges"."id") IN (SELECT "graph_id", "id" FROM "tg_locked_edges") RETURNING "tra_edges"."id"
DELETE FROM "tra_nodes" WHERE "tra_nodes"."graph_id" = $1 AND "tra_nodes"."kind" = $2 AND "tra_nodes"."id" = $3
### hardDeleteNodesBatch: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
select "graph_id", "logical_name", "owner", "table_name", "signature", "materialized_at", "last_attempted_at", "last_error" from "tra_contribution_materializations" where "tra_contribution_materializations"."graph_id" = $1
select "graph_id", "logical_name", "owner", "table_name", "signature", "materialized_at", "last_attempted_at", "last_error" from "tra_contribution_materializations" where "tra_contribution_materializations"."graph_id" = $1
DELETE FROM "tra_uniques" WHERE "tra_uniques"."graph_id" = $1 AND "tra_uniques"."concrete_kind" = $2 AND "tra_uniques"."node_id" IN ($3)
DELETE FROM "tra_fulltext" WHERE "graph_id" = $1 AND "node_kind" = $2 AND "node_id" IN ($3)
WITH "tg_locked_edges" AS ( SELECT "tra_edges"."graph_id", "tra_edges"."id" FROM "tra_edges" WHERE "tra_edges"."graph_id" = $1 AND ( ("tra_edges"."from_kind" = $2 AND "tra_edges"."from_id" IN ($3)) OR ("tra_edges"."to_kind" = $4 AND "tra_edges"."to_id" IN ($5)) ) ORDER BY "id" COLLATE "C" FOR UPDATE ) DELETE FROM "tra_edges" WHERE ("tra_edges"."graph_id", "tra_edges"."id") IN (SELECT "graph_id", "id" FROM "tg_locked_edges") RETURNING "tra_edges"."id"
DELETE FROM "tra_nodes" WHERE "tra_nodes"."graph_id" = $1 AND "tra_nodes"."kind" = $2 AND "tra_nodes"."id" IN ($3) RETURNING "tra_nodes"."id"
### insertEdge: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
INSERT INTO "tra_edges" ("graph_id", "id", "kind", "from_kind", "from_id", "to_kind", "to_id", "props", "match_identity_name", "match_identity_key", "valid_from", "valid_to", "created_at", "updated_at") VALUES ( $1, $2, $3, $4, $5, $6, $7, $8, NULL, NULL, $9, NULL, $10, $11 ) RETURNING *
### insertEdgeNoReturn: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
INSERT INTO "tra_edges" ("graph_id", "id", "kind", "from_kind", "from_id", "to_kind", "to_id", "props", "match_identity_name", "match_identity_key", "valid_from", "valid_to", "created_at", "updated_at") VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NULL, NULL, $9, NULL, $10, $11)
### insertEdgesBatch: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
INSERT INTO "tra_edges" ("graph_id", "id", "kind", "from_kind", "from_id", "to_kind", "to_id", "props", "match_identity_name", "match_identity_key", "valid_from", "valid_to", "created_at", "updated_at") SELECT "graph_id", "id", "kind", "from_kind", "from_id", "to_kind", "to_id", "props", "match_identity_name", "match_identity_key", "valid_from", "valid_to", "created_at", "updated_at" FROM json_populate_recordset((SELECT stored FROM "tra_edges" AS stored WHERE FALSE), $1::json)
### insertEdgesBatchReturning: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
INSERT INTO "tra_edges" ("graph_id", "id", "kind", "from_kind", "from_id", "to_kind", "to_id", "props", "match_identity_name", "match_identity_key", "valid_from", "valid_to", "created_at", "updated_at") SELECT "graph_id", "id", "kind", "from_kind", "from_id", "to_kind", "to_id", "props", "match_identity_name", "match_identity_key", "valid_from", "valid_to", "created_at", "updated_at" FROM json_populate_recordset((SELECT stored FROM "tra_edges" AS stored WHERE FALSE), $1::json) RETURNING *
### insertEdgesDurableBatchReturning: rejected CompilerInvariantError COMPILER_INVARIANT_ERROR
SET LOCAL typegraph.transaction_marker = '<hex>'
### updateEdge: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
UPDATE "tra_edges" SET "props" = $1, "updated_at" = $2 WHERE "tra_edges"."graph_id" = $3 AND "tra_edges"."id" = $4 AND "tra_edges"."deleted_at" IS NULL RETURNING *
### updateEdgePropsBatch: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
WITH "edge_updates" ("graph_id", "kind", "id", "props") AS MATERIALIZED ( SELECT CAST($1 AS text), CAST($2 AS text), "column1", "column2" FROM (VALUES (CAST($3 AS text), CAST($4 AS jsonb))) AS "given" ) UPDATE "tra_edges" SET "props" = "edge_updates"."props", "updated_at" = $5 FROM "edge_updates" WHERE "tra_edges"."graph_id" = "edge_updates"."graph_id" AND "tra_edges"."kind" = "edge_updates"."kind" AND "tra_edges"."id" = "edge_updates"."id" AND "tra_edges"."deleted_at" IS NULL RETURNING "tra_edges"."graph_id", "tra_edges"."id", "tra_edges"."kind", "tra_edges"."from_kind", "tra_edges"."from_id", "tra_edges"."to_kind", "tra_edges"."to_id", "tra_edges"."props", "tra_edges"."match_identity_name", "tra_edges"."match_identity_key", "tra_edges"."valid_from", "tra_edges"."valid_to", "tra_edges"."created_at", "tra_edges"."updated_at", "tra_edges"."deleted_at"
### deleteEdge: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
UPDATE "tra_edges" SET "deleted_at" = $1 WHERE "tra_edges"."graph_id" = $2 AND "tra_edges"."id" = $3 AND "tra_edges"."deleted_at" IS NULL
### deleteEdgesBatch: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
UPDATE "tra_edges" SET "deleted_at" = $1 WHERE "tra_edges"."graph_id" = $2 AND "tra_edges"."id" IN ($3) AND "tra_edges"."deleted_at" IS NULL
### hardDeleteEdge: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
DELETE FROM "tra_edges" WHERE "tra_edges"."graph_id" = $1 AND "tra_edges"."id" = $2 RETURNING "tra_edges"."id"
### hardDeleteEdgesBatch: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
DELETE FROM "tra_edges" WHERE "tra_edges"."graph_id" = $1 AND "tra_edges"."id" IN ($2) RETURNING "tra_edges"."id"
### commands.execute: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
INSERT INTO "tra_nodes" ("graph_id", "kind", "id", "props", "version", "valid_from", "valid_to", "created_at", "updated_at") VALUES ( $1, $2, $3, $4, 1, $5, NULL, $6, $7 ) RETURNING *
### insertUnique: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
INSERT INTO "tra_uniques" ("graph_id", "node_kind", "constraint_name", "key", "node_id", "concrete_kind", "deleted_at") VALUES ( $1, $2, $3, $4, $5, $6, NULL ) ON CONFLICT ("graph_id", "node_kind", "constraint_name", "key") DO UPDATE SET "node_id" = CASE WHEN "tra_uniques"."node_id" = $7 AND "tra_uniques"."concrete_kind" = $8 THEN $9 WHEN "tra_uniques"."deleted_at" IS NOT NULL THEN $10 ELSE "tra_uniques"."node_id" END, "concrete_kind" = CASE WHEN "tra_uniques"."node_id" = $11 AND "tra_uniques"."concrete_kind" = $12 THEN $13 WHEN "tra_uniques"."deleted_at" IS NOT NULL THEN $14 ELSE "tra_uniques"."concrete_kind" END, "deleted_at" = CASE WHEN "tra_uniques"."node_id" = $15 AND "tra_uniques"."concrete_kind" = $16 THEN NULL WHEN "tra_uniques"."deleted_at" IS NOT NULL THEN NULL ELSE "tra_uniques"."deleted_at" END RETURNING "node_id" as node_id, "concrete_kind" as concrete_kind
### insertUniqueBatch: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
INSERT INTO "tra_uniques" ("graph_id", "node_kind", "constraint_name", "key", "node_id", "concrete_kind", "deleted_at") SELECT "graph_id", "node_kind", "constraint_name", "key", "node_id", "concrete_kind", "deleted_at" FROM json_populate_recordset((SELECT stored FROM "tra_uniques" AS stored WHERE FALSE), $1::json) ON CONFLICT ("graph_id", "node_kind", "constraint_name", "key") DO UPDATE SET "node_id" = CASE WHEN "tra_uniques"."node_id" = excluded."node_id" AND "tra_uniques"."concrete_kind" = excluded."concrete_kind" THEN excluded."node_id" WHEN "tra_uniques"."deleted_at" IS NOT NULL THEN excluded."node_id" ELSE "tra_uniques"."node_id" END, "concrete_kind" = CASE WHEN "tra_uniques"."node_id" = excluded."node_id" AND "tra_uniques"."concrete_kind" = excluded."concrete_kind" THEN excluded."concrete_kind" WHEN "tra_uniques"."deleted_at" IS NOT NULL THEN excluded."concrete_kind" ELSE "tra_uniques"."concrete_kind" END, "deleted_at" = CASE WHEN "tra_uniques"."node_id" = excluded."node_id" AND "tra_uniques"."concrete_kind" = excluded."concrete_kind" THEN NULL WHEN "tra_uniques"."deleted_at" IS NOT NULL THEN NULL ELSE "tra_uniques"."deleted_at" END RETURNING "node_kind" as node_kind, "constraint_name" as constraint_name, "key" as key, "node_id" as node_id, "concrete_kind" as concrete_kind
### deleteUnique: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
UPDATE "tra_uniques" SET "deleted_at" = $1 WHERE "tra_uniques"."graph_id" = $2 AND "tra_uniques"."concrete_kind" = $3 AND "tra_uniques"."node_id" = $4 AND "tra_uniques"."constraint_name" = $5 AND "tra_uniques"."key" = $6 AND "tra_uniques"."node_kind" = $7 AND "tra_uniques"."deleted_at" IS NULL
### releaseUniquesByOwner: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
UPDATE "tra_uniques" SET "deleted_at" = $1 WHERE "tra_uniques"."graph_id" = $2 AND "tra_uniques"."concrete_kind" = $3 AND "tra_uniques"."node_id" = $4 AND "tra_uniques"."deleted_at" IS NULL AND "tra_uniques"."constraint_name" IN ($5)
### hardDeleteUniquesByNodeIds: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
DELETE FROM "tra_uniques" WHERE "tra_uniques"."graph_id" = $1 AND "tra_uniques"."concrete_kind" = $2 AND "tra_uniques"."node_id" IN ($3)
### hardDeleteUniquesByConcreteKind: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
DELETE FROM "tra_uniques" WHERE "graph_id" = $1 AND "concrete_kind" = $2
### claimEdgeCardinality: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
INSERT INTO "tra_edge_claims" ("graph_id", "axis", "key", "edge_id", "updated_at") VALUES ($1, $2, $3, $4, $5) ON CONFLICT ("graph_id", "axis", "key") DO UPDATE SET "updated_at" = "tra_edge_claims"."updated_at" RETURNING "axis" as axis, "key" as key, "edge_id" as holder_edge_id
### claimEdgeCardinalityGuarded: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
INSERT INTO "tra_edge_claims" ( "graph_id", "axis", "key", "edge_id", "updated_at" ) SELECT $1, $2, $3, $4, $5 WHERE NOT EXISTS ( SELECT 1 FROM "tra_edges" WHERE "tra_edges"."graph_id" = $6 AND "tra_edges"."id" <> $7 AND "tra_edges"."deleted_at" IS NULL AND "tra_edges"."kind" = $8 AND "tra_edges"."from_kind" = $9 AND "tra_edges"."from_id" = $10 ) ON CONFLICT ( "graph_id", "axis", "key" ) DO UPDATE SET "updated_at" = "tra_edge_claims"."updated_at" RETURNING "edge_id" AS holder_edge_id
### claimEdgeCardinalityBatch: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
INSERT INTO "tra_edge_claims" ("graph_id", "axis", "key", "edge_id", "updated_at") VALUES ($1, $2, $3, $4, $5) ON CONFLICT ("graph_id", "axis", "key") DO UPDATE SET "updated_at" = "tra_edge_claims"."updated_at" RETURNING "axis" as axis, "key" as key, "edge_id" as holder_edge_id
### purgeEdgeClaims: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
DELETE FROM "tra_edge_claims" WHERE ( "graph_id", "axis", "key" ) IN ( SELECT "tra_edge_claims"."graph_id", "tra_edge_claims"."axis", "tra_edge_claims"."key" FROM "tra_edge_claims" WHERE "tra_edge_claims"."graph_id" = $1 AND "tra_edge_claims"."edge_id" IN ($2) ORDER BY "tra_edge_claims"."axis" COLLATE "C", "tra_edge_claims"."key" COLLATE "C" FOR UPDATE )
### upsertEmbedding: rejected StoreNotInitializedError STORE_NOT_INITIALIZED
SET LOCAL typegraph.transaction_marker = '<hex>'
select "graph_id", "logical_name", "owner", "table_name", "signature", "materialized_at", "last_attempted_at", "last_error" from "tra_contribution_materializations" where "tra_contribution_materializations"."graph_id" = $1
### upsertEmbeddingBatch: rejected StoreNotInitializedError STORE_NOT_INITIALIZED
SET LOCAL typegraph.transaction_marker = '<hex>'
select "graph_id", "logical_name", "owner", "table_name", "signature", "materialized_at", "last_attempted_at", "last_error" from "tra_contribution_materializations" where "tra_contribution_materializations"."graph_id" = $1
### deleteEmbedding: rejected StoreNotInitializedError STORE_NOT_INITIALIZED
SET LOCAL typegraph.transaction_marker = '<hex>'
select "graph_id", "logical_name", "owner", "table_name", "signature", "materialized_at", "last_attempted_at", "last_error" from "tra_contribution_materializations" where "tra_contribution_materializations"."graph_id" = $1
### deleteEmbeddingBatch: rejected StoreNotInitializedError STORE_NOT_INITIALIZED
SET LOCAL typegraph.transaction_marker = '<hex>'
select "graph_id", "logical_name", "owner", "table_name", "signature", "materialized_at", "last_attempted_at", "last_error" from "tra_contribution_materializations" where "tra_contribution_materializations"."graph_id" = $1
### upsertFulltext: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
select "graph_id", "logical_name", "owner", "table_name", "signature", "materialized_at", "last_attempted_at", "last_error" from "tra_contribution_materializations" where "tra_contribution_materializations"."graph_id" = $1
select "graph_id", "logical_name", "owner", "table_name", "signature", "materialized_at", "last_attempted_at", "last_error" from "tra_contribution_materializations" where "tra_contribution_materializations"."graph_id" = $1
INSERT INTO "tra_fulltext" ("graph_id", "node_kind", "node_id", "content", "language", "updated_at") VALUES ( $1, $2, $3, $4, $5::regconfig, $6 ) ON CONFLICT ("graph_id", "node_kind", "node_id") DO UPDATE SET "content" = EXCLUDED."content", "language" = EXCLUDED."language", "updated_at" = EXCLUDED."updated_at"
### upsertFulltextBatch: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
select "graph_id", "logical_name", "owner", "table_name", "signature", "materialized_at", "last_attempted_at", "last_error" from "tra_contribution_materializations" where "tra_contribution_materializations"."graph_id" = $1
select "graph_id", "logical_name", "owner", "table_name", "signature", "materialized_at", "last_attempted_at", "last_error" from "tra_contribution_materializations" where "tra_contribution_materializations"."graph_id" = $1
INSERT INTO "tra_fulltext" ("graph_id", "node_kind", "node_id", "content", "language", "updated_at") VALUES ( $1, $2, $3, $4, $5::regconfig, $6 ) ON CONFLICT ("graph_id", "node_kind", "node_id") DO UPDATE SET "content" = EXCLUDED."content", "language" = EXCLUDED."language", "updated_at" = EXCLUDED."updated_at"
### deleteFulltext: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
select "graph_id", "logical_name", "owner", "table_name", "signature", "materialized_at", "last_attempted_at", "last_error" from "tra_contribution_materializations" where "tra_contribution_materializations"."graph_id" = $1
select "graph_id", "logical_name", "owner", "table_name", "signature", "materialized_at", "last_attempted_at", "last_error" from "tra_contribution_materializations" where "tra_contribution_materializations"."graph_id" = $1
DELETE FROM "tra_fulltext" WHERE "graph_id" = $1 AND "node_kind" = $2 AND "node_id" = $3
### deleteFulltextBatch: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
select "graph_id", "logical_name", "owner", "table_name", "signature", "materialized_at", "last_attempted_at", "last_error" from "tra_contribution_materializations" where "tra_contribution_materializations"."graph_id" = $1
select "graph_id", "logical_name", "owner", "table_name", "signature", "materialized_at", "last_attempted_at", "last_error" from "tra_contribution_materializations" where "tra_contribution_materializations"."graph_id" = $1
DELETE FROM "tra_fulltext" WHERE "graph_id" = $1 AND "node_kind" = $2 AND "node_id" IN ($3)
### recordIndexMaterialization: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
insert into "tra_index_materializations" ("index_name", "graph_id", "entity", "kind", "signature", "schema_version", "materialized_at", "last_attempted_at", "last_error", "building_since", "claim_token") values ($1, $2, $3, $4, $5, $6, $7, $8, default, default, default) on conflict ("index_name") do update set "graph_id" = excluded."graph_id", "entity" = excluded."entity", "kind" = excluded."kind", "signature" = excluded."signature", "schema_version" = excluded."schema_version", "materialized_at" = excluded."materialized_at", "last_attempted_at" = excluded."last_attempted_at", "last_error" = excluded."last_error"
### claimIndexMaterialization: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
INSERT INTO "tra_index_materializations" ( "index_name", "graph_id", "entity", "kind", "signature", "schema_version", "last_attempted_at", "building_since", "claim_token" ) VALUES ( $1, $2, $3, $4, $5, $6, now(), now(), $7 ) ON CONFLICT ("index_name") DO UPDATE SET "building_since" = now(), "claim_token" = EXCLUDED."claim_token" WHERE "tra_index_materializations"."building_since" IS NULL OR "tra_index_materializations"."building_since" < now() - ($8 * interval '1 millisecond') RETURNING "index_name"
### releaseIndexMaterializationClaim: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
UPDATE "tra_index_materializations" SET "building_since" = NULL, "claim_token" = NULL WHERE "index_name" = $1 AND "claim_token" = $2
### recordContributionMaterialization: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
insert into "tra_contribution_materializations" ("graph_id", "logical_name", "owner", "table_name", "signature", "materialized_at", "last_attempted_at", "last_error") values ($1, $2, $3, $4, $5, $6, $7, default) on conflict ("graph_id","logical_name","owner","table_name") do update set "signature" = excluded."signature", "materialized_at" = excluded."materialized_at", "last_attempted_at" = excluded."last_attempted_at", "last_error" = excluded."last_error"
### rebuildContribution: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
CREATE TABLE IF NOT EXISTS "tra_contribution_materializations" ( "graph_id" TEXT NOT NULL, "logical_name" TEXT NOT NULL, "owner" TEXT NOT NULL, "table_name" TEXT NOT NULL, "signature" TEXT NOT NULL, "materialized_at" TIMESTAMPTZ, "last_attempted_at" TIMESTAMPTZ NOT NULL, "last_error" TEXT, PRIMARY KEY ("graph_id", "logical_name", "owner", "table_name") );
select "graph_id", "logical_name", "owner", "table_name", "signature", "materialized_at", "last_attempted_at", "last_error" from "tra_contribution_materializations" where "tra_contribution_materializations"."graph_id" = $1
select "graph_id", "logical_name", "owner", "table_name", "signature", "materialized_at", "last_attempted_at", "last_error" from "tra_contribution_materializations" where "tra_contribution_materializations"."graph_id" = $1
SELECT c.relname AS table_name FROM pg_catalog.pg_class AS c WHERE c.relname = $1 AND c.relkind IN ('r', 'p', 'v', 'm', 'f') AND pg_catalog.pg_table_is_visible(c.oid) LIMIT 1
SELECT DISTINCT "graph_id" FROM "tra_fulltext" WHERE "graph_id" <> $1 LIMIT $2
savepoint "s0"
SELECT pg_advisory_xact_lock(hashtext($1)), current_setting('transaction_isolation') AS transaction_isolation
SELECT "tra_schema_versions"."version" FROM "tra_schema_versions" WHERE "tra_schema_versions"."graph_id" = $1 AND "tra_schema_versions"."is_active" = TRUE FOR UPDATE
SELECT pg_advisory_xact_lock(hashtext($1), 0)
LOCK TABLE "tra_fulltext" IN ACCESS EXCLUSIVE MODE NOWAIT
SELECT DISTINCT "graph_id" FROM "tra_fulltext" WHERE "graph_id" <> $1 LIMIT $2
DROP TABLE IF EXISTS "tra_fulltext";
CREATE TABLE IF NOT EXISTS "tra_fulltext" ( "graph_id" TEXT NOT NULL, "node_kind" TEXT NOT NULL, "node_id" TEXT NOT NULL, "content" TEXT NOT NULL, "language" regconfig NOT NULL, "tsv" tsvector NOT NULL GENERATED ALWAYS AS (to_tsvector("language", "content")) STORED, "updated_at" TIMESTAMPTZ NOT NULL, PRIMARY KEY ("graph_id", "node_kind", "node_id") );
CREATE INDEX IF NOT EXISTS "tra_fulltext_tsv_idx" ON "tra_fulltext" USING GIN ("tsv");
CREATE INDEX IF NOT EXISTS "tra_fulltext_kind_idx" ON "tra_fulltext" ("graph_id", "node_kind");
INSERT INTO "tra_contribution_materializations" (graph_id, logical_name, owner, table_name, signature, materialized_at, last_attempted_at, last_error) VALUES ( $1, $2, $3, $4, $5, $6, $7, NULL ) ON CONFLICT (graph_id, logical_name, owner, table_name) DO UPDATE SET signature = excluded.signature, materialized_at = excluded.materialized_at, last_attempted_at = excluded.last_attempted_at, last_error = excluded.last_error
INSERT INTO "tra_contribution_materializations" (graph_id, logical_name, owner, table_name, signature, materialized_at, last_attempted_at, last_error) VALUES ( $1, $2, $3, $4, $5, $6, $7, NULL ) ON CONFLICT (graph_id, logical_name, owner, table_name) DO UPDATE SET signature = excluded.signature, materialized_at = excluded.materialized_at, last_attempted_at = excluded.last_attempted_at, last_error = excluded.last_error
### repairContributions: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
select "graph_id", "logical_name", "owner", "table_name", "signature", "materialized_at", "last_attempted_at", "last_error" from "tra_contribution_materializations" where "tra_contribution_materializations"."graph_id" = $1
select "graph_id", "logical_name", "owner", "table_name", "signature", "materialized_at", "last_attempted_at", "last_error" from "tra_contribution_materializations" where "tra_contribution_materializations"."graph_id" = $1
SELECT c.relname AS table_name FROM pg_catalog.pg_class AS c WHERE c.relname = $1 AND c.relkind IN ('r', 'p', 'v', 'm', 'f') AND pg_catalog.pg_table_is_visible(c.oid) LIMIT 1
select "graph_id", "logical_name", "owner", "table_name", "signature", "materialized_at", "last_attempted_at", "last_error" from "tra_contribution_materializations" where "tra_contribution_materializations"."graph_id" = $1
select "graph_id", "logical_name", "owner", "table_name", "signature", "materialized_at", "last_attempted_at", "last_error" from "tra_contribution_materializations" where "tra_contribution_materializations"."graph_id" = $1
SELECT c.relname AS table_name FROM pg_catalog.pg_class AS c WHERE c.relname = $1 AND c.relkind IN ('r', 'p', 'v', 'm', 'f') AND pg_catalog.pg_table_is_visible(c.oid) LIMIT 1
### recordKindRemoval: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
insert into "tra_kind_removals" ("graph_id", "kind_name", "entity", "schema_version", "removed_at", "last_attempted_at", "last_error") values ($1, $2, $3, $4, default, $5, default) on conflict ("graph_id","kind_name","entity","schema_version") do update set "entity" = excluded."entity", "schema_version" = excluded."schema_version", "removed_at" = COALESCE(excluded."removed_at", "tra_kind_removals"."removed_at"), "last_attempted_at" = excluded."last_attempted_at", "last_error" = excluded."last_error"
### setReconciliationMarker: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
insert into "tra_reconciliation_markers" ("graph_id", "reconciled_to_version") values ($1, $2) on conflict ("graph_id") do update set "reconciled_to_version" = $3
### refreshStatistics: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
ANALYZE (SKIP_LOCKED) "tra_nodes"
ANALYZE (SKIP_LOCKED) "tra_edges"
ANALYZE (SKIP_LOCKED) "tra_uniques"
ANALYZE (SKIP_LOCKED) "tra_fulltext"
SELECT c.relname AS table_name FROM pg_catalog.pg_class AS c WHERE c.relname = $1 AND c.relkind IN ('r', 'p', 'v', 'm', 'f') AND pg_catalog.pg_table_is_visible(c.oid) LIMIT 1
SELECT c.relname AS table_name FROM pg_catalog.pg_class AS c WHERE c.relname = $1 AND c.relkind IN ('r', 'p', 'v', 'm', 'f') AND pg_catalog.pg_table_is_visible(c.oid) LIMIT 1
SELECT c.relname AS table_name FROM pg_catalog.pg_class AS c WHERE c.relname = $1 AND c.relkind IN ('r', 'p', 'v', 'm', 'f') AND pg_catalog.pg_table_is_visible(c.oid) LIMIT 1
SELECT c.relname AS table_name FROM pg_catalog.pg_class AS c WHERE c.relname = $1 AND c.relkind IN ('r', 'p', 'v', 'm', 'f') AND pg_catalog.pg_table_is_visible(c.oid) LIMIT 1
SELECT c.relname AS table_name FROM pg_catalog.pg_class AS c WHERE c.relname = $1 AND c.relkind IN ('r', 'p', 'v', 'm', 'f') AND pg_catalog.pg_table_is_visible(c.oid) LIMIT 1
SELECT c.relname AS table_name FROM pg_catalog.pg_class AS c WHERE c.relname = $1 AND c.relkind IN ('r', 'p', 'v', 'm', 'f') AND pg_catalog.pg_table_is_visible(c.oid) LIMIT 1
SELECT c.relname AS table_name FROM pg_catalog.pg_class AS c WHERE c.relname = $1 AND c.relkind IN ('r', 'p', 'v', 'm', 'f') AND pg_catalog.pg_table_is_visible(c.oid) LIMIT 1
ANALYZE (SKIP_LOCKED) "tra_recorded_nodes"
ANALYZE (SKIP_LOCKED) "tra_recorded_edges"
ANALYZE (SKIP_LOCKED) "tra_recorded_clock"
ANALYZE (SKIP_LOCKED) "tra_recorded_identity_assertions"
ANALYZE (SKIP_LOCKED) "tra_identity_assertions"
ANALYZE (SKIP_LOCKED) "tra_identity_closure"
ANALYZE (SKIP_LOCKED) "tra_identity_separation"
### commitSchemaVersion: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
select "version" from "tra_base_schema_versions" where "tra_base_schema_versions"."installation" = $1
savepoint "s0"
SELECT pg_advisory_xact_lock(hashtext($1)), current_setting('transaction_isolation') AS transaction_isolation
SELECT "tra_schema_versions"."version" FROM "tra_schema_versions" WHERE "tra_schema_versions"."graph_id" = $1 AND "tra_schema_versions"."is_active" = TRUE FOR UPDATE
SELECT * FROM "tra_schema_versions" WHERE "tra_schema_versions"."graph_id" = $1 AND "tra_schema_versions"."version" = $2
SELECT * FROM "tra_schema_versions" WHERE "tra_schema_versions"."graph_id" = $1 AND "tra_schema_versions"."is_active" = TRUE
UPDATE "tra_schema_versions" SET "is_active" = FALSE WHERE "tra_schema_versions"."graph_id" = $1
INSERT INTO "tra_schema_versions" ("graph_id", "version", "schema_hash", "schema_doc", "created_at", "is_active") VALUES ( $1, $2, $3, $4, $5, TRUE ) RETURNING *
### commitSchemaVersionIfKindsEmpty: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
select "version" from "tra_base_schema_versions" where "tra_base_schema_versions"."installation" = $1
savepoint "s0"
SELECT pg_advisory_xact_lock(hashtext($1)), current_setting('transaction_isolation') AS transaction_isolation
SELECT "tra_schema_versions"."version" FROM "tra_schema_versions" WHERE "tra_schema_versions"."graph_id" = $1 AND "tra_schema_versions"."is_active" = TRUE FOR UPDATE
SELECT * FROM "tra_schema_versions" WHERE "tra_schema_versions"."graph_id" = $1 AND "tra_schema_versions"."version" = $2
SELECT * FROM "tra_schema_versions" WHERE "tra_schema_versions"."graph_id" = $1 AND "tra_schema_versions"."is_active" = TRUE
SELECT COUNT(*) as count FROM "tra_nodes" WHERE "tra_nodes"."graph_id" = $1 AND "tra_nodes"."kind" = $2
### commitSchemaVersionWithPreflight: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
select "version" from "tra_base_schema_versions" where "tra_base_schema_versions"."installation" = $1
savepoint "s0"
SELECT pg_advisory_xact_lock(hashtext($1)), current_setting('transaction_isolation') AS transaction_isolation
SELECT "tra_schema_versions"."version" FROM "tra_schema_versions" WHERE "tra_schema_versions"."graph_id" = $1 AND "tra_schema_versions"."is_active" = TRUE FOR UPDATE
SELECT * FROM "tra_schema_versions" WHERE "tra_schema_versions"."graph_id" = $1 AND "tra_schema_versions"."version" = $2
SELECT * FROM "tra_schema_versions" WHERE "tra_schema_versions"."graph_id" = $1 AND "tra_schema_versions"."is_active" = TRUE
UPDATE "tra_schema_versions" SET "is_active" = FALSE WHERE "tra_schema_versions"."graph_id" = $1
INSERT INTO "tra_schema_versions" ("graph_id", "version", "schema_hash", "schema_doc", "created_at", "is_active") VALUES ( $1, $2, $3, $4, $5, TRUE ) RETURNING *
### instantiateGraphTemplate: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
WITH locked AS ( SELECT pg_advisory_xact_lock(hashtext($1)) ), template AS ( SELECT schema_hash, schema_doc FROM "tra_graph_templates" WHERE template_id = $2 AND schema_hash = $3 ), inserted AS ( INSERT INTO "tra_schema_versions" (graph_id, version, schema_hash, schema_doc, created_at, is_active) SELECT $4, 1, $5, jsonb_set(jsonb_set(jsonb_set(template.schema_doc, '{graphId}', to_jsonb($6::text), true), '{version}', '1'::jsonb, true), '{generatedAt}', to_jsonb(to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')), true), clock_timestamp(), TRUE FROM template, locked WHERE NOT EXISTS ( SELECT 1 FROM "tra_schema_versions" WHERE graph_id = $7 AND (version != 1 OR schema_hash != $8 OR is_active != TRUE) ) ON CONFLICT(graph_id, version) DO UPDATE SET schema_hash = EXCLUDED.schema_hash WHERE "tra_schema_versions".schema_hash = EXCLUDED.schema_hash AND "tra_schema_versions".is_active = TRUE RETURNING * ), markers AS ( INSERT INTO "tra_contribution_materializations" ( graph_id, logical_name, owner, table_name, signature, materialized_at, last_attempted_at, last_error ) SELECT $9, source.logical_name, source.owner, source.table_name, source.signature, source.materialized_at, source.last_attempted_at, source.last_error FROM template CROSS JOIN inserted JOIN "tra_contribution_materializations" AS source ON source.graph_id = (template.schema_doc ->> 'graphId') ON CONFLICT (graph_id, logical_name, owner, table_name) DO UPDATE SET signature = EXCLUDED.signature, materialized_at = EXCLUDED.materialized_at, last_attempted_at = EXCLUDED.last_attempted_at, last_error = EXCLUDED.last_error ) SELECT * FROM inserted
### registerGraphTemplate: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
insert into "tra_graph_templates" ("template_id", "schema_hash", "schema_doc", "created_at") values ($1, $2, $3, $4) on conflict do nothing
select "template_id", "schema_hash", "schema_doc", "created_at" from "tra_graph_templates" where "tra_graph_templates"."template_id" = $1
### setActiveVersion: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
savepoint "s0"
SELECT pg_advisory_xact_lock(hashtext($1)), current_setting('transaction_isolation') AS transaction_isolation
SELECT "tra_schema_versions"."version" FROM "tra_schema_versions" WHERE "tra_schema_versions"."graph_id" = $1 AND "tra_schema_versions"."is_active" = TRUE FOR UPDATE
SELECT * FROM "tra_schema_versions" WHERE "tra_schema_versions"."graph_id" = $1 AND "tra_schema_versions"."is_active" = TRUE
SELECT * FROM "tra_schema_versions" WHERE "tra_schema_versions"."graph_id" = $1 AND "tra_schema_versions"."version" = $2
UPDATE "tra_schema_versions" SET "is_active" = FALSE WHERE "tra_schema_versions"."graph_id" = $1
UPDATE "tra_schema_versions" SET "is_active" = TRUE WHERE "tra_schema_versions"."graph_id" = $1 AND "tra_schema_versions"."version" = $2
### setActiveVersionWithPreflight: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
savepoint "s0"
SELECT pg_advisory_xact_lock(hashtext($1)), current_setting('transaction_isolation') AS transaction_isolation
SELECT "tra_schema_versions"."version" FROM "tra_schema_versions" WHERE "tra_schema_versions"."graph_id" = $1 AND "tra_schema_versions"."is_active" = TRUE FOR UPDATE
SELECT * FROM "tra_schema_versions" WHERE "tra_schema_versions"."graph_id" = $1 AND "tra_schema_versions"."is_active" = TRUE
SELECT * FROM "tra_schema_versions" WHERE "tra_schema_versions"."graph_id" = $1 AND "tra_schema_versions"."version" = $2
UPDATE "tra_schema_versions" SET "is_active" = FALSE WHERE "tra_schema_versions"."graph_id" = $1
UPDATE "tra_schema_versions" SET "is_active" = TRUE WHERE "tra_schema_versions"."graph_id" = $1 AND "tra_schema_versions"."version" = $2
### lockSchemaVersionForWrite: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
SELECT "tra_schema_versions"."version" AS version FROM "tra_schema_versions" WHERE "tra_schema_versions"."graph_id" = $1 AND "tra_schema_versions"."is_active" = TRUE FOR SHARE
### lockSchemaVersionAndGraphWrite: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
WITH "schema_fence" AS MATERIALIZED ( SELECT "tra_schema_versions"."version" FROM "tra_schema_versions" WHERE "tra_schema_versions"."graph_id" = $1 AND "tra_schema_versions"."version" = $2 AND "tra_schema_versions"."is_active" = TRUE FOR SHARE ), "graph_write_lock" AS MATERIALIZED ( SELECT pg_advisory_xact_lock(hashtext($3), hashtext($4)) AS "lock_token" FROM "schema_fence" ) SELECT TRUE AS "fence_acquired", current_setting('transaction_isolation') AS "transaction_isolation" FROM "graph_write_lock"
### adoptBaseSchema: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
select "version" from "tra_base_schema_versions" where "tra_base_schema_versions"."installation" = $1
### assertBaseSchemaCurrent: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
select "version" from "tra_base_schema_versions" where "tra_base_schema_versions"."installation" = $1
### bootstrapTables: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
select "version" from "tra_base_schema_versions" where "tra_base_schema_versions"."installation" = $1
CREATE TABLE IF NOT EXISTS "tra_nodes" ( "graph_id" TEXT NOT NULL, "kind" TEXT NOT NULL, "id" TEXT NOT NULL, "props" JSONB NOT NULL, "version" INTEGER NOT NULL DEFAULT 1, "valid_from" TIMESTAMPTZ, "valid_to" TIMESTAMPTZ, "created_at" TIMESTAMPTZ NOT NULL, "updated_at" TIMESTAMPTZ NOT NULL, "deleted_at" TIMESTAMPTZ, PRIMARY KEY ("graph_id", "kind", "id") );
CREATE INDEX IF NOT EXISTS "tra_nodes_kind_created_idx" ON "tra_nodes" ("graph_id", "kind", "deleted_at", "created_at");
CREATE INDEX IF NOT EXISTS "tra_nodes_live_created_idx" ON "tra_nodes" ("graph_id", "kind", "created_at", "id") WHERE "deleted_at" IS NULL;
CREATE INDEX IF NOT EXISTS "tra_nodes_deleted_idx" ON "tra_nodes" ("graph_id", "deleted_at");
CREATE INDEX IF NOT EXISTS "tra_nodes_valid_idx" ON "tra_nodes" ("graph_id", "valid_from", "valid_to");
CREATE INDEX IF NOT EXISTS "tra_nodes_id_idx" ON "tra_nodes" ("graph_id", "id");
CREATE INDEX IF NOT EXISTS "tra_nodes_graph_id_bytes_idx" ON "tra_nodes" ("graph_id" COLLATE "C");
CREATE TABLE IF NOT EXISTS "tra_edges" ( "graph_id" TEXT NOT NULL, "id" TEXT NOT NULL, "kind" TEXT NOT NULL, "from_kind" TEXT NOT NULL, "from_id" TEXT NOT NULL, "to_kind" TEXT NOT NULL, "to_id" TEXT NOT NULL, "props" JSONB NOT NULL, "match_identity_name" TEXT, "match_identity_key" TEXT, "valid_from" TIMESTAMPTZ, "valid_to" TIMESTAMPTZ, "created_at" TIMESTAMPTZ NOT NULL, "updated_at" TIMESTAMPTZ NOT NULL, "deleted_at" TIMESTAMPTZ, PRIMARY KEY ("graph_id", "id"), CONSTRAINT "tra_edges_match_identity_pair_check" CHECK (("match_identity_name" IS NULL) = ("match_identity_key" IS NULL)) );
CREATE UNIQUE INDEX IF NOT EXISTS "tra_edges_match_identity_uq" ON "tra_edges" ("graph_id", "kind", "match_identity_name", "match_identity_key");
CREATE INDEX IF NOT EXISTS "tra_edges_from_idx" ON "tra_edges" ("graph_id", "from_kind", "from_id", "kind", "to_kind", "deleted_at", "valid_from", "valid_to", "to_id");
CREATE INDEX IF NOT EXISTS "tra_edges_to_idx" ON "tra_edges" ("graph_id", "to_kind", "to_id", "kind", "from_kind", "deleted_at", "valid_from", "valid_to", "from_id");
CREATE INDEX IF NOT EXISTS "tra_edges_kind_created_idx" ON "tra_edges" ("graph_id", "kind", "deleted_at", "created_at");
CREATE INDEX IF NOT EXISTS "tra_edges_live_created_idx" ON "tra_edges" ("graph_id", "kind", "created_at", "id") WHERE "deleted_at" IS NULL;
CREATE INDEX IF NOT EXISTS "tra_edges_deleted_idx" ON "tra_edges" ("graph_id", "deleted_at");
CREATE INDEX IF NOT EXISTS "tra_edges_valid_idx" ON "tra_edges" ("graph_id", "valid_from", "valid_to");
CREATE INDEX IF NOT EXISTS "tra_edges_cardinality_idx" ON "tra_edges" ("graph_id", "kind", "from_kind", "from_id", "valid_to");
CREATE INDEX IF NOT EXISTS "tra_edges_graph_id_bytes_idx" ON "tra_edges" ("graph_id" COLLATE "C");
CREATE TABLE IF NOT EXISTS "tra_recorded_nodes" ( "history_id" TEXT NOT NULL, "graph_id" TEXT NOT NULL, "kind" TEXT NOT NULL, "id" TEXT NOT NULL, "props" JSONB NOT NULL, "version" INTEGER NOT NULL, "valid_from" TIMESTAMPTZ, "valid_to" TIMESTAMPTZ, "created_at" TIMESTAMPTZ NOT NULL, "updated_at" TIMESTAMPTZ NOT NULL, "deleted_at" TIMESTAMPTZ, "recorded_from" BIGINT NOT NULL, "recorded_to" BIGINT NOT NULL, "op" TEXT NOT NULL, "schema_version" INTEGER, "tx_id" TEXT, "meta" JSONB, PRIMARY KEY ("history_id") );
CREATE INDEX IF NOT EXISTS "tra_recorded_nodes_entity_idx" ON "tra_recorded_nodes" ("graph_id", "kind", "id", "recorded_from", "recorded_to");
CREATE INDEX IF NOT EXISTS "tra_recorded_nodes_open_idx" ON "tra_recorded_nodes" ("graph_id", "recorded_to");
CREATE INDEX IF NOT EXISTS "tra_recorded_nodes_valid_idx" ON "tra_recorded_nodes" ("graph_id", "valid_from", "valid_to");
CREATE INDEX IF NOT EXISTS "tra_recorded_nodes_id_idx" ON "tra_recorded_nodes" ("graph_id", "id");
CREATE INDEX IF NOT EXISTS "tra_recorded_nodes_since_idx" ON "tra_recorded_nodes" ("graph_id", "recorded_from");
CREATE TABLE IF NOT EXISTS "tra_recorded_edges" ( "history_id" TEXT NOT NULL, "graph_id" TEXT NOT NULL, "id" TEXT NOT NULL, "kind" TEXT NOT NULL, "from_kind" TEXT NOT NULL, "from_id" TEXT NOT NULL, "to_kind" TEXT NOT NULL, "to_id" TEXT NOT NULL, "props" JSONB NOT NULL, "valid_from" TIMESTAMPTZ, "valid_to" TIMESTAMPTZ, "created_at" TIMESTAMPTZ NOT NULL, "updated_at" TIMESTAMPTZ NOT NULL, "deleted_at" TIMESTAMPTZ, "recorded_from" BIGINT NOT NULL, "recorded_to" BIGINT NOT NULL, "op" TEXT NOT NULL, "schema_version" INTEGER, "tx_id" TEXT, "meta" JSONB, PRIMARY KEY ("history_id") );
CREATE INDEX IF NOT EXISTS "tra_recorded_edges_entity_idx" ON "tra_recorded_edges" ("graph_id", "kind", "id", "recorded_from", "recorded_to");
CREATE INDEX IF NOT EXISTS "tra_recorded_edges_open_idx" ON "tra_recorded_edges" ("graph_id", "recorded_to");
CREATE INDEX IF NOT EXISTS "tra_recorded_edges_from_idx" ON "tra_recorded_edges" ("graph_id", "from_kind", "from_id", "kind", "to_kind", "recorded_from", "recorded_to");
CREATE INDEX IF NOT EXISTS "tra_recorded_edges_to_idx" ON "tra_recorded_edges" ("graph_id", "to_kind", "to_id", "kind", "from_kind", "recorded_from", "recorded_to");
CREATE INDEX IF NOT EXISTS "tra_recorded_edges_valid_idx" ON "tra_recorded_edges" ("graph_id", "valid_from", "valid_to");
CREATE INDEX IF NOT EXISTS "tra_recorded_edges_adjacency_from_idx" ON "tra_recorded_edges" ("graph_id", "from_kind", "from_id", "kind" COLLATE "C", "recorded_from", "id" COLLATE "C", "history_id" COLLATE "C");
CREATE INDEX IF NOT EXISTS "tra_recorded_edges_adjacency_to_idx" ON "tra_recorded_edges" ("graph_id", "to_kind", "to_id", "kind" COLLATE "C", "recorded_from", "id" COLLATE "C", "history_id" COLLATE "C");
CREATE INDEX IF NOT EXISTS "tra_recorded_edges_since_idx" ON "tra_recorded_edges" ("graph_id", "recorded_from");
CREATE TABLE IF NOT EXISTS "tra_recorded_clock" ( "graph_id" TEXT NOT NULL, "revision" BIGINT NOT NULL, "recorded_at" TIMESTAMPTZ NOT NULL, "anchor_retention" TEXT, PRIMARY KEY ("graph_id") );
CREATE TABLE IF NOT EXISTS "tra_recorded_anchors" ( "graph_id" TEXT NOT NULL, "origin" TEXT NOT NULL, "revision" BIGINT NOT NULL, "recorded_at" TEXT NOT NULL, PRIMARY KEY ("graph_id", "origin", "revision") );
CREATE INDEX IF NOT EXISTS "tra_recorded_anchors_time_idx" ON "tra_recorded_anchors" ("graph_id", "origin", "recorded_at", "revision");
CREATE TABLE IF NOT EXISTS "tra_store_operations" ( "graph_id" TEXT NOT NULL, "origin" TEXT NOT NULL, "scope" TEXT NOT NULL, "idempotency_key" TEXT NOT NULL, "operation_digest" TEXT NOT NULL, "evidence" TEXT NOT NULL, PRIMARY KEY ("graph_id", "origin", "scope", "idempotency_key") );
CREATE TABLE IF NOT EXISTS "tra_revision_origins" ( "graph_id" TEXT NOT NULL, "origin" TEXT NOT NULL, PRIMARY KEY ("graph_id") );
CREATE TABLE IF NOT EXISTS "tra_revision_changes" ( "entry_id" TEXT NOT NULL, "graph_id" TEXT NOT NULL, "revision" BIGINT NOT NULL, "complete" BOOLEAN NOT NULL, "entity" TEXT NOT NULL, "kind" TEXT NOT NULL, "id" TEXT NOT NULL );
CREATE INDEX IF NOT EXISTS "tra_revision_changes_graph_revision_idx" ON "tra_revision_changes" ("graph_id", "revision");
CREATE TABLE IF NOT EXISTS "tra_identity_assertions" ( "graph_id" TEXT NOT NULL, "id" TEXT NOT NULL, "rel" TEXT NOT NULL, "a_kind" TEXT NOT NULL, "a_id" TEXT NOT NULL, "b_kind" TEXT NOT NULL, "b_id" TEXT NOT NULL, "valid_from" TIMESTAMPTZ NOT NULL, "valid_to" TIMESTAMPTZ, "created_at" TIMESTAMPTZ NOT NULL, "updated_at" TIMESTAMPTZ NOT NULL, "deleted_at" TIMESTAMPTZ, "ended_by_kind" TEXT, "ended_by_id" TEXT, PRIMARY KEY ("graph_id", "id"), CONSTRAINT "tra_identity_assertions_ended_by_check" CHECK ((ended_by_kind IS NULL) = (ended_by_id IS NULL) AND (ended_by_kind IS NULL OR (valid_to IS NOT NULL AND ((ended_by_kind = a_kind AND ended_by_id = a_id) OR (ended_by_kind = b_kind AND ended_by_id = b_id))))) );
CREATE INDEX IF NOT EXISTS "tra_identity_assertions_a_idx" ON "tra_identity_assertions" ("graph_id", "a_kind", "a_id", "valid_to");
CREATE INDEX IF NOT EXISTS "tra_identity_assertions_b_idx" ON "tra_identity_assertions" ("graph_id", "b_kind", "b_id", "valid_to");
CREATE UNIQUE INDEX IF NOT EXISTS "tra_identity_assertions_current_pair_idx" ON "tra_identity_assertions" ("graph_id", "rel", "a_kind", "a_id", "b_kind", "b_id") WHERE "valid_to" IS NULL;
CREATE TABLE IF NOT EXISTS "tra_recorded_identity_assertions" ( "history_id" TEXT NOT NULL, "graph_id" TEXT NOT NULL, "id" TEXT NOT NULL, "rel" TEXT NOT NULL, "a_kind" TEXT NOT NULL, "a_id" TEXT NOT NULL, "b_kind" TEXT NOT NULL, "b_id" TEXT NOT NULL, "valid_from" TIMESTAMPTZ NOT NULL, "valid_to" TIMESTAMPTZ, "created_at" TIMESTAMPTZ NOT NULL, "updated_at" TIMESTAMPTZ NOT NULL, "deleted_at" TIMESTAMPTZ, "ended_by_kind" TEXT, "ended_by_id" TEXT, "recorded_from" BIGINT NOT NULL, "recorded_to" BIGINT NOT NULL, "op" TEXT NOT NULL, "schema_version" INTEGER, "tx_id" TEXT, "meta" JSONB, PRIMARY KEY ("history_id") );
CREATE INDEX IF NOT EXISTS "tra_recorded_identity_assertions_entity_idx" ON "tra_recorded_identity_assertions" ("graph_id", "id", "recorded_from", "recorded_to");
CREATE INDEX IF NOT EXISTS "tra_recorded_identity_assertions_a_idx" ON "tra_recorded_identity_assertions" ("graph_id", "a_kind", "a_id", "recorded_from", "recorded_to");
CREATE INDEX IF NOT EXISTS "tra_recorded_identity_assertions_b_idx" ON "tra_recorded_identity_assertions" ("graph_id", "b_kind", "b_id", "recorded_from", "recorded_to");
CREATE INDEX IF NOT EXISTS "tra_recorded_identity_assertions_since_idx" ON "tra_recorded_identity_assertions" ("graph_id", "recorded_from");
CREATE TABLE IF NOT EXISTS "tra_identity_closure" ( "graph_id" TEXT NOT NULL, "member_kind" TEXT NOT NULL, "member_id" TEXT NOT NULL, "class_kind" TEXT NOT NULL, "class_id" TEXT NOT NULL, PRIMARY KEY ("graph_id", "member_kind", "member_id") );
CREATE INDEX IF NOT EXISTS "tra_identity_closure_class_idx" ON "tra_identity_closure" ("graph_id", "class_kind", "class_id");
CREATE TABLE IF NOT EXISTS "tra_identity_separation" ( "graph_id" TEXT NOT NULL, "class_key_low" TEXT NOT NULL, "class_key_high" TEXT NOT NULL, PRIMARY KEY ("graph_id", "class_key_low", "class_key_high"), CONSTRAINT "tra_identity_separation_ordered_pair_check" CHECK (class_key_low COLLATE "C" < class_key_high COLLATE "C") );
CREATE INDEX IF NOT EXISTS "tra_identity_separation_high_idx" ON "tra_identity_separation" ("graph_id", "class_key_high");
CREATE TABLE IF NOT EXISTS "tra_identity_transitions" ( "graph_id" TEXT NOT NULL, "transition_id" TEXT NOT NULL, "recorded_revision" BIGINT NOT NULL, "recorded_at" TIMESTAMPTZ NOT NULL, "valid_at" TIMESTAMPTZ NOT NULL, "cause" TEXT NOT NULL, "class_kind" TEXT NOT NULL, "class_id" TEXT NOT NULL, "prior_class_kind" TEXT, "prior_class_id" TEXT, "assertion_ids" JSONB NOT NULL, "decision" JSONB, "tx_id" TEXT, "restored_at" TIMESTAMPTZ, PRIMARY KEY ("graph_id", "transition_id") );
CREATE INDEX IF NOT EXISTS "tra_identity_transitions_class_idx" ON "tra_identity_transitions" ("graph_id", "class_kind", "class_id", "recorded_revision");
CREATE INDEX IF NOT EXISTS "tra_identity_transitions_revision_idx" ON "tra_identity_transitions" ("graph_id", "recorded_revision");
CREATE INDEX IF NOT EXISTS "tra_identity_transitions_prior_class_idx" ON "tra_identity_transitions" ("graph_id", "prior_class_kind", "prior_class_id", "recorded_revision");
CREATE TABLE IF NOT EXISTS "tra_identity_transition_retention" ( "graph_id" TEXT NOT NULL, "pruned_before_revision" BIGINT NOT NULL, "pruned_before_recorded_at" TIMESTAMPTZ, "restored_pruned_before_revision" BIGINT, "restored_pruned_before_recorded_at" TIMESTAMPTZ, PRIMARY KEY ("graph_id") );
CREATE TABLE IF NOT EXISTS "tra_uniques" ( "graph_id" TEXT NOT NULL, "node_kind" TEXT NOT NULL, "constraint_name" TEXT NOT NULL, "key" TEXT NOT NULL, "node_id" TEXT NOT NULL, "concrete_kind" TEXT NOT NULL, "deleted_at" TIMESTAMPTZ, PRIMARY KEY ("graph_id", "node_kind", "constraint_name", "key") );
CREATE INDEX IF NOT EXISTS "tra_uniques_node_idx" ON "tra_uniques" ("graph_id", "concrete_kind", "node_id");
CREATE TABLE IF NOT EXISTS "tra_edge_claims" ( "graph_id" TEXT NOT NULL, "axis" TEXT NOT NULL, "key" TEXT NOT NULL, "edge_id" TEXT NOT NULL, "updated_at" TIMESTAMPTZ NOT NULL, PRIMARY KEY ("graph_id", "axis", "key") );
CREATE INDEX IF NOT EXISTS "tra_edge_claims_edge_idx" ON "tra_edge_claims" ("graph_id", "edge_id");
CREATE TABLE IF NOT EXISTS "tra_fences" ( "key" TEXT NOT NULL, "generation" BIGINT NOT NULL, PRIMARY KEY ("key") );
CREATE TABLE IF NOT EXISTS "tra_base_schema_versions" ( "installation" INTEGER NOT NULL, "version" INTEGER NOT NULL, "updated_at" TIMESTAMPTZ NOT NULL, PRIMARY KEY ("installation"), CONSTRAINT "tra_base_schema_versions_singleton_check" CHECK ("installation" = 1) );
CREATE TABLE IF NOT EXISTS "tra_schema_versions" ( "graph_id" TEXT NOT NULL, "version" INTEGER NOT NULL, "schema_hash" TEXT NOT NULL, "schema_doc" JSONB NOT NULL, "created_at" TIMESTAMPTZ NOT NULL, "is_active" BOOLEAN NOT NULL DEFAULT FALSE, PRIMARY KEY ("graph_id", "version") );
CREATE INDEX IF NOT EXISTS "tra_schema_versions_active_idx" ON "tra_schema_versions" ("graph_id", "is_active");
CREATE INDEX IF NOT EXISTS "tra_schema_versions_graph_id_bytes_idx" ON "tra_schema_versions" ("graph_id" COLLATE "C");
CREATE UNIQUE INDEX IF NOT EXISTS "tra_schema_versions_one_active_per_graph_idx" ON "tra_schema_versions" ("graph_id") WHERE "is_active" = TRUE;
CREATE TABLE IF NOT EXISTS "tra_graph_templates" ( "template_id" TEXT NOT NULL, "schema_hash" TEXT NOT NULL, "schema_doc" JSONB NOT NULL, "created_at" TIMESTAMPTZ NOT NULL, PRIMARY KEY ("template_id") );
CREATE TABLE IF NOT EXISTS "tra_index_materializations" ( "index_name" TEXT NOT NULL, "graph_id" TEXT NOT NULL, "entity" TEXT NOT NULL, "kind" TEXT NOT NULL, "signature" TEXT NOT NULL, "schema_version" INTEGER NOT NULL, "materialized_at" TIMESTAMPTZ, "last_attempted_at" TIMESTAMPTZ NOT NULL, "last_error" TEXT, "building_since" TIMESTAMPTZ, "claim_token" TEXT, PRIMARY KEY ("index_name") );
CREATE TABLE IF NOT EXISTS "tra_contribution_materializations" ( "graph_id" TEXT NOT NULL, "logical_name" TEXT NOT NULL, "owner" TEXT NOT NULL, "table_name" TEXT NOT NULL, "signature" TEXT NOT NULL, "materialized_at" TIMESTAMPTZ, "last_attempted_at" TIMESTAMPTZ NOT NULL, "last_error" TEXT, PRIMARY KEY ("graph_id", "logical_name", "owner", "table_name") );
CREATE TABLE IF NOT EXISTS "tra_kind_removals" ( "graph_id" TEXT NOT NULL, "kind_name" TEXT NOT NULL, "entity" TEXT NOT NULL, "schema_version" INTEGER NOT NULL, "removed_at" TIMESTAMPTZ, "last_attempted_at" TIMESTAMPTZ NOT NULL, "last_error" TEXT, PRIMARY KEY ("graph_id", "kind_name", "entity", "schema_version") );
CREATE TABLE IF NOT EXISTS "tra_reconciliation_markers" ( "graph_id" TEXT NOT NULL, "reconciled_to_version" INTEGER NOT NULL, PRIMARY KEY ("graph_id") );
CREATE TABLE IF NOT EXISTS "tra_fulltext" ( "graph_id" TEXT NOT NULL, "node_kind" TEXT NOT NULL, "node_id" TEXT NOT NULL, "content" TEXT NOT NULL, "language" regconfig NOT NULL, "tsv" tsvector NOT NULL GENERATED ALWAYS AS (to_tsvector("language", "content")) STORED, "updated_at" TIMESTAMPTZ NOT NULL, PRIMARY KEY ("graph_id", "node_kind", "node_id") );
CREATE INDEX IF NOT EXISTS "tra_fulltext_tsv_idx" ON "tra_fulltext" USING GIN ("tsv");
CREATE INDEX IF NOT EXISTS "tra_fulltext_kind_idx" ON "tra_fulltext" ("graph_id", "node_kind");
### ensureExtension: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
savepoint "s0"
SELECT pg_advisory_xact_lock(hashtext($1), 0)
CREATE EXTENSION IF NOT EXISTS "pg_trgm";
### ensureTrigramExtension: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
savepoint "s0"
SELECT pg_advisory_xact_lock(hashtext($1), 0)
CREATE EXTENSION IF NOT EXISTS "pg_trgm";
### ensureFulltextTable: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
select "graph_id", "logical_name", "owner", "table_name", "signature", "materialized_at", "last_attempted_at", "last_error" from "tra_contribution_materializations" where "tra_contribution_materializations"."graph_id" = $1
select "graph_id", "logical_name", "owner", "table_name", "signature", "materialized_at", "last_attempted_at", "last_error" from "tra_contribution_materializations" where "tra_contribution_materializations"."graph_id" = $1
select "graph_id", "logical_name", "owner", "table_name", "signature", "materialized_at", "last_attempted_at", "last_error" from "tra_contribution_materializations" where "tra_contribution_materializations"."graph_id" = $1
select "graph_id", "logical_name", "owner", "table_name", "signature", "materialized_at", "last_attempted_at", "last_error" from "tra_contribution_materializations" where "tra_contribution_materializations"."graph_id" = $1
select "graph_id", "logical_name", "owner", "table_name", "signature", "materialized_at", "last_attempted_at", "last_error" from "tra_contribution_materializations" where "tra_contribution_materializations"."graph_id" = $1
### ensureIdentityTables: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
SELECT c.relname AS table_name FROM pg_catalog.pg_class AS c WHERE c.relname = $1 AND c.relkind IN ('r', 'p', 'v', 'm', 'f') AND pg_catalog.pg_table_is_visible(c.oid) LIMIT 1
SELECT c.relname AS table_name FROM pg_catalog.pg_class AS c WHERE c.relname = $1 AND c.relkind IN ('r', 'p', 'v', 'm', 'f') AND pg_catalog.pg_table_is_visible(c.oid) LIMIT 1
SELECT c.relname AS table_name FROM pg_catalog.pg_class AS c WHERE c.relname = $1 AND c.relkind IN ('r', 'p', 'v', 'm', 'f') AND pg_catalog.pg_table_is_visible(c.oid) LIMIT 1
SELECT c.relname AS table_name FROM pg_catalog.pg_class AS c WHERE c.relname = $1 AND c.relkind IN ('r', 'p', 'v', 'm', 'f') AND pg_catalog.pg_table_is_visible(c.oid) LIMIT 1
SELECT c.relname AS table_name FROM pg_catalog.pg_class AS c WHERE c.relname = $1 AND c.relkind IN ('r', 'p', 'v', 'm', 'f') AND pg_catalog.pg_table_is_visible(c.oid) LIMIT 1
SELECT c.relname AS table_name FROM pg_catalog.pg_class AS c WHERE c.relname = $1 AND c.relkind IN ('r', 'p', 'v', 'm', 'f') AND pg_catalog.pg_table_is_visible(c.oid) LIMIT 1
CREATE TABLE IF NOT EXISTS "tra_identity_assertions" ( "graph_id" TEXT NOT NULL, "id" TEXT NOT NULL, "rel" TEXT NOT NULL, "a_kind" TEXT NOT NULL, "a_id" TEXT NOT NULL, "b_kind" TEXT NOT NULL, "b_id" TEXT NOT NULL, "valid_from" TIMESTAMPTZ NOT NULL, "valid_to" TIMESTAMPTZ, "created_at" TIMESTAMPTZ NOT NULL, "updated_at" TIMESTAMPTZ NOT NULL, "deleted_at" TIMESTAMPTZ, "ended_by_kind" TEXT, "ended_by_id" TEXT, PRIMARY KEY ("graph_id", "id"), CONSTRAINT "tra_identity_assertions_ended_by_check" CHECK ((ended_by_kind IS NULL) = (ended_by_id IS NULL) AND (ended_by_kind IS NULL OR (valid_to IS NOT NULL AND ((ended_by_kind = a_kind AND ended_by_id = a_id) OR (ended_by_kind = b_kind AND ended_by_id = b_id))))) );
CREATE INDEX IF NOT EXISTS "tra_identity_assertions_a_idx" ON "tra_identity_assertions" ("graph_id", "a_kind", "a_id", "valid_to");
CREATE INDEX IF NOT EXISTS "tra_identity_assertions_b_idx" ON "tra_identity_assertions" ("graph_id", "b_kind", "b_id", "valid_to");
CREATE UNIQUE INDEX IF NOT EXISTS "tra_identity_assertions_current_pair_idx" ON "tra_identity_assertions" ("graph_id", "rel", "a_kind", "a_id", "b_kind", "b_id") WHERE "valid_to" IS NULL;
CREATE TABLE IF NOT EXISTS "tra_recorded_identity_assertions" ( "history_id" TEXT NOT NULL, "graph_id" TEXT NOT NULL, "id" TEXT NOT NULL, "rel" TEXT NOT NULL, "a_kind" TEXT NOT NULL, "a_id" TEXT NOT NULL, "b_kind" TEXT NOT NULL, "b_id" TEXT NOT NULL, "valid_from" TIMESTAMPTZ NOT NULL, "valid_to" TIMESTAMPTZ, "created_at" TIMESTAMPTZ NOT NULL, "updated_at" TIMESTAMPTZ NOT NULL, "deleted_at" TIMESTAMPTZ, "ended_by_kind" TEXT, "ended_by_id" TEXT, "recorded_from" BIGINT NOT NULL, "recorded_to" BIGINT NOT NULL, "op" TEXT NOT NULL, "schema_version" INTEGER, "tx_id" TEXT, "meta" JSONB, PRIMARY KEY ("history_id") );
CREATE INDEX IF NOT EXISTS "tra_recorded_identity_assertions_entity_idx" ON "tra_recorded_identity_assertions" ("graph_id", "id", "recorded_from", "recorded_to");
CREATE INDEX IF NOT EXISTS "tra_recorded_identity_assertions_a_idx" ON "tra_recorded_identity_assertions" ("graph_id", "a_kind", "a_id", "recorded_from", "recorded_to");
CREATE INDEX IF NOT EXISTS "tra_recorded_identity_assertions_b_idx" ON "tra_recorded_identity_assertions" ("graph_id", "b_kind", "b_id", "recorded_from", "recorded_to");
CREATE INDEX IF NOT EXISTS "tra_recorded_identity_assertions_since_idx" ON "tra_recorded_identity_assertions" ("graph_id", "recorded_from");
CREATE TABLE IF NOT EXISTS "tra_identity_closure" ( "graph_id" TEXT NOT NULL, "member_kind" TEXT NOT NULL, "member_id" TEXT NOT NULL, "class_kind" TEXT NOT NULL, "class_id" TEXT NOT NULL, PRIMARY KEY ("graph_id", "member_kind", "member_id") );
CREATE INDEX IF NOT EXISTS "tra_identity_closure_class_idx" ON "tra_identity_closure" ("graph_id", "class_kind", "class_id");
CREATE TABLE IF NOT EXISTS "tra_identity_separation" ( "graph_id" TEXT NOT NULL, "class_key_low" TEXT NOT NULL, "class_key_high" TEXT NOT NULL, PRIMARY KEY ("graph_id", "class_key_low", "class_key_high"), CONSTRAINT "tra_identity_separation_ordered_pair_check" CHECK (class_key_low COLLATE "C" < class_key_high COLLATE "C") );
CREATE INDEX IF NOT EXISTS "tra_identity_separation_high_idx" ON "tra_identity_separation" ("graph_id", "class_key_high");
CREATE TABLE IF NOT EXISTS "tra_identity_transitions" ( "graph_id" TEXT NOT NULL, "transition_id" TEXT NOT NULL, "recorded_revision" BIGINT NOT NULL, "recorded_at" TIMESTAMPTZ NOT NULL, "valid_at" TIMESTAMPTZ NOT NULL, "cause" TEXT NOT NULL, "class_kind" TEXT NOT NULL, "class_id" TEXT NOT NULL, "prior_class_kind" TEXT, "prior_class_id" TEXT, "assertion_ids" JSONB NOT NULL, "decision" JSONB, "tx_id" TEXT, "restored_at" TIMESTAMPTZ, PRIMARY KEY ("graph_id", "transition_id") );
CREATE INDEX IF NOT EXISTS "tra_identity_transitions_class_idx" ON "tra_identity_transitions" ("graph_id", "class_kind", "class_id", "recorded_revision");
CREATE INDEX IF NOT EXISTS "tra_identity_transitions_revision_idx" ON "tra_identity_transitions" ("graph_id", "recorded_revision");
CREATE INDEX IF NOT EXISTS "tra_identity_transitions_prior_class_idx" ON "tra_identity_transitions" ("graph_id", "prior_class_kind", "prior_class_id", "recorded_revision");
CREATE TABLE IF NOT EXISTS "tra_identity_transition_retention" ( "graph_id" TEXT NOT NULL, "pruned_before_revision" BIGINT NOT NULL, "pruned_before_recorded_at" TIMESTAMPTZ, "restored_pruned_before_revision" BIGINT, "restored_pruned_before_recorded_at" TIMESTAMPTZ, PRIMARY KEY ("graph_id") );
### ensureIndexMaterializationsTable: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
CREATE TABLE IF NOT EXISTS "tra_index_materializations" ( "index_name" TEXT NOT NULL, "graph_id" TEXT NOT NULL, "entity" TEXT NOT NULL, "kind" TEXT NOT NULL, "signature" TEXT NOT NULL, "schema_version" INTEGER NOT NULL, "materialized_at" TIMESTAMPTZ, "last_attempted_at" TIMESTAMPTZ NOT NULL, "last_error" TEXT, "building_since" TIMESTAMPTZ, "claim_token" TEXT, PRIMARY KEY ("index_name") );
ALTER TABLE "tra_index_materializations" ADD COLUMN IF NOT EXISTS "building_since" timestamptz;
ALTER TABLE "tra_index_materializations" ADD COLUMN IF NOT EXISTS "claim_token" text;
### ensureContributionMaterializationsTable: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
CREATE TABLE IF NOT EXISTS "tra_contribution_materializations" ( "graph_id" TEXT NOT NULL, "logical_name" TEXT NOT NULL, "owner" TEXT NOT NULL, "table_name" TEXT NOT NULL, "signature" TEXT NOT NULL, "materialized_at" TIMESTAMPTZ, "last_attempted_at" TIMESTAMPTZ NOT NULL, "last_error" TEXT, PRIMARY KEY ("graph_id", "logical_name", "owner", "table_name") );
### ensureKindRemovalsTable: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
CREATE TABLE IF NOT EXISTS "tra_kind_removals" ( "graph_id" TEXT NOT NULL, "kind_name" TEXT NOT NULL, "entity" TEXT NOT NULL, "schema_version" INTEGER NOT NULL, "removed_at" TIMESTAMPTZ, "last_attempted_at" TIMESTAMPTZ NOT NULL, "last_error" TEXT, PRIMARY KEY ("graph_id", "kind_name", "entity", "schema_version") );
### ensureReconciliationMarkersTable: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
CREATE TABLE IF NOT EXISTS "tra_reconciliation_markers" ( "graph_id" TEXT NOT NULL, "reconciled_to_version" INTEGER NOT NULL, PRIMARY KEY ("graph_id") );
### ensureRevisionOriginsTable: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
CREATE TABLE IF NOT EXISTS "tra_revision_origins" ( "graph_id" TEXT NOT NULL, "origin" TEXT NOT NULL, PRIMARY KEY ("graph_id") );
### ensureRevisionChangesJournal: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
CREATE TABLE IF NOT EXISTS "tra_revision_changes" ( "entry_id" TEXT NOT NULL, "graph_id" TEXT NOT NULL, "revision" BIGINT NOT NULL, "complete" BOOLEAN NOT NULL, "entity" TEXT NOT NULL, "kind" TEXT NOT NULL, "id" TEXT NOT NULL );
DO $install$ BEGIN PERFORM pg_advisory_xact_lock(hashtext('typegraph_record_revision_change')); IF to_regprocedure('typegraph_record_revision_change()') IS NULL THEN EXECUTE $definition$ CREATE FUNCTION "typegraph_record_revision_change"() RETURNS trigger LANGUAGE plpgsql AS $tg$ DECLARE changed_graph text; changed_kind text; changed_id text; next_revision bigint; BEGIN IF TG_OP = 'DELETE' THEN changed_graph := OLD.graph_id; changed_kind := COALESCE(to_jsonb(OLD)->>'kind', ''); changed_id := COALESCE(to_jsonb(OLD)->>'id', ''); ELSE changed_graph := NEW.graph_id; changed_kind := COALESCE(to_jsonb(NEW)->>'kind', ''); changed_id := COALESCE(to_jsonb(NEW)->>'id', ''); END IF; IF TG_ARGV[2] = 'identity' THEN changed_kind := ''; changed_id := ''; END IF; IF to_regclass(format('%I', TG_ARGV[1])) IS NULL THEN next_revision := 1; ELSE EXECUTE format('SELECT COALESCE((SELECT revision FROM %I WHERE graph_id = $1), 0) + 1', TG_ARGV[1]) INTO next_revision USING changed_graph; END IF; EXECUTE format('INSERT INTO %I (entry_id, graph_id, revision, complete, entity, kind, id) VALUES (md5(random()::text || clock_timestamp()::text || txid_current()::text || $1), $1, $2, $3, $4, $5, $6)', TG_ARGV[0]) USING changed_graph, next_revision, TG_ARGV[2] <> 'identity', TG_ARGV[2], changed_kind, changed_id; RETURN NULL; END; $tg$ $definition$; END IF; END; $install$
DO $tg$ BEGIN PERFORM pg_advisory_xact_lock(hashtext('typegraph_record_revision_change')); IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'tg_rc_node_tra_nodes' AND tgrelid = '"tra_nodes"'::regclass) THEN CREATE TRIGGER "tg_rc_node_tra_nodes" AFTER INSERT OR UPDATE OR DELETE ON "tra_nodes" FOR EACH ROW EXECUTE FUNCTION "typegraph_record_revision_change"('tra_revision_changes', 'tra_recorded_clock', 'node'); END IF; END; $tg$
DO $tg$ BEGIN PERFORM pg_advisory_xact_lock(hashtext('typegraph_record_revision_change')); IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'tg_rc_edge_tra_edges' AND tgrelid = '"tra_edges"'::regclass) THEN CREATE TRIGGER "tg_rc_edge_tra_edges" AFTER INSERT OR UPDATE OR DELETE ON "tra_edges" FOR EACH ROW EXECUTE FUNCTION "typegraph_record_revision_change"('tra_revision_changes', 'tra_recorded_clock', 'edge'); END IF; END; $tg$
DO $tg$ BEGIN PERFORM pg_advisory_xact_lock(hashtext('typegraph_record_revision_change')); IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'tg_rc_identity_tra_identity_assertions' AND tgrelid = '"tra_identity_assertions"'::regclass) THEN CREATE TRIGGER "tg_rc_identity_tra_identity_assertions" AFTER INSERT OR UPDATE OR DELETE ON "tra_identity_assertions" FOR EACH ROW EXECUTE FUNCTION "typegraph_record_revision_change"('tra_revision_changes', 'tra_recorded_clock', 'identity'); END IF; END; $tg$
### ensureEdgeMatchIdentityStorage: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
SELECT to_regclass($1) AS table_name, EXISTS ( SELECT 1 FROM pg_attribute WHERE attrelid = to_regclass($2) AND attname = 'match_identity_name' AND NOT attisdropped ) AS has_name, EXISTS ( SELECT 1 FROM pg_attribute WHERE attrelid = to_regclass($3) AND attname = 'match_identity_key' AND NOT attisdropped ) AS has_key, EXISTS ( SELECT 1 FROM pg_constraint WHERE conrelid = to_regclass($4) AND conname = $5 ) AS has_check, to_regclass($6) IS NOT NULL AS has_index
### ensureRuntimeContributions: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
select "graph_id", "logical_name", "owner", "table_name", "signature", "materialized_at", "last_attempted_at", "last_error" from "tra_contribution_materializations" where "tra_contribution_materializations"."graph_id" = $1
select "graph_id", "logical_name", "owner", "table_name", "signature", "materialized_at", "last_attempted_at", "last_error" from "tra_contribution_materializations" where "tra_contribution_materializations"."graph_id" = $1
select "graph_id", "logical_name", "owner", "table_name", "signature", "materialized_at", "last_attempted_at", "last_error" from "tra_contribution_materializations" where "tra_contribution_materializations"."graph_id" = $1
select "graph_id", "logical_name", "owner", "table_name", "signature", "materialized_at", "last_attempted_at", "last_error" from "tra_contribution_materializations" where "tra_contribution_materializations"."graph_id" = $1
select "graph_id", "logical_name", "owner", "table_name", "signature", "materialized_at", "last_attempted_at", "last_error" from "tra_contribution_materializations" where "tra_contribution_materializations"."graph_id" = $1
### ensureVectorSlotContribution: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
select "graph_id", "logical_name", "owner", "table_name", "signature", "materialized_at", "last_attempted_at", "last_error" from "tra_contribution_materializations" where "tra_contribution_materializations"."graph_id" = $1
CREATE TABLE IF NOT EXISTS "tra_contribution_materializations" ( "graph_id" TEXT NOT NULL, "logical_name" TEXT NOT NULL, "owner" TEXT NOT NULL, "table_name" TEXT NOT NULL, "signature" TEXT NOT NULL, "materialized_at" TIMESTAMPTZ, "last_attempted_at" TIMESTAMPTZ NOT NULL, "last_error" TEXT, PRIMARY KEY ("graph_id", "logical_name", "owner", "table_name") );
select "graph_id", "logical_name", "owner", "table_name", "signature", "materialized_at", "last_attempted_at", "last_error" from "tra_contribution_materializations" where "tra_contribution_materializations"."graph_id" = $1
CREATE TABLE IF NOT EXISTS "tg_vec_<graph>_raperson_embe_5a44675c" ( "graph_id" TEXT NOT NULL, "node_id" TEXT NOT NULL, "embedding" vector(2) NOT NULL, "created_at" TIMESTAMPTZ NOT NULL, "updated_at" TIMESTAMPTZ NOT NULL, PRIMARY KEY ("graph_id", "node_id") );
insert into "tra_contribution_materializations" ("graph_id", "logical_name", "owner", "table_name", "signature", "materialized_at", "last_attempted_at", "last_error") values ($1, $2, $3, $4, $5, $6, $7, default) on conflict ("graph_id","logical_name","owner","table_name") do update set "signature" = excluded."signature", "materialized_at" = excluded."materialized_at", "last_attempted_at" = excluded."last_attempted_at", "last_error" = excluded."last_error"
### ensureVectorSlotContributions: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
select "graph_id", "logical_name", "owner", "table_name", "signature", "materialized_at", "last_attempted_at", "last_error" from "tra_contribution_materializations" where "tra_contribution_materializations"."graph_id" = $1
CREATE TABLE IF NOT EXISTS "tra_contribution_materializations" ( "graph_id" TEXT NOT NULL, "logical_name" TEXT NOT NULL, "owner" TEXT NOT NULL, "table_name" TEXT NOT NULL, "signature" TEXT NOT NULL, "materialized_at" TIMESTAMPTZ, "last_attempted_at" TIMESTAMPTZ NOT NULL, "last_error" TEXT, PRIMARY KEY ("graph_id", "logical_name", "owner", "table_name") );
select "graph_id", "logical_name", "owner", "table_name", "signature", "materialized_at", "last_attempted_at", "last_error" from "tra_contribution_materializations" where "tra_contribution_materializations"."graph_id" = $1
CREATE TABLE IF NOT EXISTS "tg_vec_<graph>_raperson_embe_5a44675c" ( "graph_id" TEXT NOT NULL, "node_id" TEXT NOT NULL, "embedding" vector(2) NOT NULL, "created_at" TIMESTAMPTZ NOT NULL, "updated_at" TIMESTAMPTZ NOT NULL, PRIMARY KEY ("graph_id", "node_id") );
insert into "tra_contribution_materializations" ("graph_id", "logical_name", "owner", "table_name", "signature", "materialized_at", "last_attempted_at", "last_error") values ($1, $2, $3, $4, $5, $6, $7, default) on conflict ("graph_id","logical_name","owner","table_name") do update set "signature" = excluded."signature", "materialized_at" = excluded."materialized_at", "last_attempted_at" = excluded."last_attempted_at", "last_error" = excluded."last_error"
### deleteVectorSlotContribution: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
delete from "tra_contribution_materializations" where ("tra_contribution_materializations"."graph_id" = $1 and "tra_contribution_materializations"."logical_name" = $2 and "tra_contribution_materializations"."owner" = $3 and "tra_contribution_materializations"."table_name" = $4)
### deleteSchemaVectorSlotContribution: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
DELETE FROM "tra_contribution_materializations" WHERE graph_id = $1 AND logical_name = $2 AND owner = $3 AND table_name = $4
### createVectorIndex: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
select "graph_id", "logical_name", "owner", "table_name", "signature", "materialized_at", "last_attempted_at", "last_error" from "tra_contribution_materializations" where "tra_contribution_materializations"."graph_id" = $1
CREATE TABLE IF NOT EXISTS "tra_contribution_materializations" ( "graph_id" TEXT NOT NULL, "logical_name" TEXT NOT NULL, "owner" TEXT NOT NULL, "table_name" TEXT NOT NULL, "signature" TEXT NOT NULL, "materialized_at" TIMESTAMPTZ, "last_attempted_at" TIMESTAMPTZ NOT NULL, "last_error" TEXT, PRIMARY KEY ("graph_id", "logical_name", "owner", "table_name") );
select "graph_id", "logical_name", "owner", "table_name", "signature", "materialized_at", "last_attempted_at", "last_error" from "tra_contribution_materializations" where "tra_contribution_materializations"."graph_id" = $1
CREATE TABLE IF NOT EXISTS "tg_vec_<graph>_raperson_embe_5a44675c" ( "graph_id" TEXT NOT NULL, "node_id" TEXT NOT NULL, "embedding" vector(2) NOT NULL, "created_at" TIMESTAMPTZ NOT NULL, "updated_at" TIMESTAMPTZ NOT NULL, PRIMARY KEY ("graph_id", "node_id") );
insert into "tra_contribution_materializations" ("graph_id", "logical_name", "owner", "table_name", "signature", "materialized_at", "last_attempted_at", "last_error") values ($1, $2, $3, $4, $5, $6, $7, default) on conflict ("graph_id","logical_name","owner","table_name") do update set "signature" = excluded."signature", "materialized_at" = excluded."materialized_at", "last_attempted_at" = excluded."last_attempted_at", "last_error" = excluded."last_error"
ALTER TABLE "tg_vec_<graph>_raperson_embe_5a44675c" RESET (parallel_workers)
CREATE INDEX IF NOT EXISTS "tg_vecidx_<graph>_raperson_e_5a44675c" ON "tg_vec_<graph>_raperson_embe_5a44675c" USING hnsw ("embedding" vector_cosine_ops) WITH (m = 16, ef_construction = 64);
### dropVectorIndex: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
DROP INDEX IF EXISTS "tg_vecidx_<graph>_raperson_e_5a44675c"
### executeDdl: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
CREATE TABLE ra_probe (x INTEGER)
### executeSchemaDdl: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
CREATE TABLE ra_schema_probe (x INTEGER)
### assertRuntimeContributionsInitialized: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
select "graph_id", "logical_name", "owner", "table_name", "signature", "materialized_at", "last_attempted_at", "last_error" from "tra_contribution_materializations" where "tra_contribution_materializations"."graph_id" = $1
select "graph_id", "logical_name", "owner", "table_name", "signature", "materialized_at", "last_attempted_at", "last_error" from "tra_contribution_materializations" where "tra_contribution_materializations"."graph_id" = $1
### assertVectorSlotInitialized: rejected StoreNotInitializedError STORE_NOT_INITIALIZED
SET LOCAL typegraph.transaction_marker = '<hex>'
select "graph_id", "logical_name", "owner", "table_name", "signature", "materialized_at", "last_attempted_at", "last_error" from "tra_contribution_materializations" where "tra_contribution_materializations"."graph_id" = $1
### assertVectorSlotsInitialized: rejected StoreNotInitializedError STORE_NOT_INITIALIZED
SET LOCAL typegraph.transaction_marker = '<hex>'
select "graph_id", "logical_name", "owner", "table_name", "signature", "materialized_at", "last_attempted_at", "last_error" from "tra_contribution_materializations" where "tra_contribution_materializations"."graph_id" = $1
### tableExists: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
SELECT c.relname AS table_name FROM pg_catalog.pg_class AS c WHERE c.relname = $1 AND c.relkind IN ('r', 'p', 'v', 'm', 'f') AND pg_catalog.pg_table_is_visible(c.oid) LIMIT 1
### clearGraph: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
DELETE FROM "tra_fulltext" WHERE "graph_id" = $1
SELECT c.relname AS table_name FROM pg_catalog.pg_class AS c WHERE c.relname = $1 AND c.relkind IN ('r', 'p', 'v', 'm', 'f') AND pg_catalog.pg_table_is_visible(c.oid) LIMIT 1
DELETE FROM "tra_recorded_identity_assertions" WHERE "tra_recorded_identity_assertions"."graph_id" = $1
SELECT c.relname AS table_name FROM pg_catalog.pg_class AS c WHERE c.relname = $1 AND c.relkind IN ('r', 'p', 'v', 'm', 'f') AND pg_catalog.pg_table_is_visible(c.oid) LIMIT 1
DELETE FROM "tra_recorded_edges" WHERE "tra_recorded_edges"."graph_id" = $1
SELECT c.relname AS table_name FROM pg_catalog.pg_class AS c WHERE c.relname = $1 AND c.relkind IN ('r', 'p', 'v', 'm', 'f') AND pg_catalog.pg_table_is_visible(c.oid) LIMIT 1
DELETE FROM "tra_recorded_nodes" WHERE "tra_recorded_nodes"."graph_id" = $1
SELECT c.relname AS table_name FROM pg_catalog.pg_class AS c WHERE c.relname = $1 AND c.relkind IN ('r', 'p', 'v', 'm', 'f') AND pg_catalog.pg_table_is_visible(c.oid) LIMIT 1
DELETE FROM "tra_recorded_clock" WHERE "tra_recorded_clock"."graph_id" = $1
SELECT c.relname AS table_name FROM pg_catalog.pg_class AS c WHERE c.relname = $1 AND c.relkind IN ('r', 'p', 'v', 'm', 'f') AND pg_catalog.pg_table_is_visible(c.oid) LIMIT 1
DELETE FROM "tra_identity_transition_retention" WHERE "tra_identity_transition_retention"."graph_id" = $1
SELECT c.relname AS table_name FROM pg_catalog.pg_class AS c WHERE c.relname = $1 AND c.relkind IN ('r', 'p', 'v', 'm', 'f') AND pg_catalog.pg_table_is_visible(c.oid) LIMIT 1
DELETE FROM "tra_identity_transitions" WHERE "tra_identity_transitions"."graph_id" = $1
SELECT c.relname AS table_name FROM pg_catalog.pg_class AS c WHERE c.relname = $1 AND c.relkind IN ('r', 'p', 'v', 'm', 'f') AND pg_catalog.pg_table_is_visible(c.oid) LIMIT 1
DELETE FROM "tra_identity_separation" WHERE "tra_identity_separation"."graph_id" = $1
SELECT c.relname AS table_name FROM pg_catalog.pg_class AS c WHERE c.relname = $1 AND c.relkind IN ('r', 'p', 'v', 'm', 'f') AND pg_catalog.pg_table_is_visible(c.oid) LIMIT 1
DELETE FROM "tra_identity_closure" WHERE "tra_identity_closure"."graph_id" = $1
SELECT c.relname AS table_name FROM pg_catalog.pg_class AS c WHERE c.relname = $1 AND c.relkind IN ('r', 'p', 'v', 'm', 'f') AND pg_catalog.pg_table_is_visible(c.oid) LIMIT 1
DELETE FROM "tra_identity_assertions" WHERE "tra_identity_assertions"."graph_id" = $1
DELETE FROM "tra_uniques" WHERE "tra_uniques"."graph_id" = $1
SELECT c.relname AS table_name FROM pg_catalog.pg_class AS c WHERE c.relname = $1 AND c.relkind IN ('r', 'p', 'v', 'm', 'f') AND pg_catalog.pg_table_is_visible(c.oid) LIMIT 1
DELETE FROM "tra_edge_claims" WHERE "tra_edge_claims"."graph_id" = $1
DELETE FROM "tra_nodes" WHERE "tra_nodes"."graph_id" = $1
DELETE FROM "tra_edges" WHERE "tra_edges"."graph_id" = $1
SELECT c.relname AS table_name FROM pg_catalog.pg_class AS c WHERE c.relname = $1 AND c.relkind IN ('r', 'p', 'v', 'm', 'f') AND pg_catalog.pg_table_is_visible(c.oid) LIMIT 1
DELETE FROM "tra_revision_changes" WHERE "tra_revision_changes"."graph_id" = $1
DELETE FROM "tra_index_materializations" WHERE "tra_index_materializations"."graph_id" = $1
DELETE FROM "tra_kind_removals" WHERE "tra_kind_removals"."graph_id" = $1
DELETE FROM "tra_reconciliation_markers" WHERE "tra_reconciliation_markers"."graph_id" = $1
SELECT c.relname AS table_name FROM pg_catalog.pg_class AS c WHERE c.relname = $1 AND c.relkind IN ('r', 'p', 'v', 'm', 'f') AND pg_catalog.pg_table_is_visible(c.oid) LIMIT 1
DELETE FROM "tra_contribution_materializations" WHERE "tra_contribution_materializations"."graph_id" = $1
DELETE FROM "tra_schema_versions" WHERE "tra_schema_versions"."graph_id" = $1
SELECT c.relname AS table_name FROM pg_catalog.pg_class AS c WHERE c.relname = $1 AND c.relkind IN ('r', 'p', 'v', 'm', 'f') AND pg_catalog.pg_table_is_visible(c.oid) LIMIT 1
DELETE FROM "tra_revision_origins" WHERE "tra_revision_origins"."graph_id" = $1
SELECT c.relname AS table_name FROM pg_catalog.pg_class AS c WHERE c.relname = $1 AND c.relkind IN ('r', 'p', 'v', 'm', 'f') AND pg_catalog.pg_table_is_visible(c.oid) LIMIT 1
DELETE FROM "tra_recorded_anchors" WHERE "tra_recorded_anchors"."graph_id" = $1
SELECT c.relname AS table_name FROM pg_catalog.pg_class AS c WHERE c.relname = $1 AND c.relkind IN ('r', 'p', 'v', 'm', 'f') AND pg_catalog.pg_table_is_visible(c.oid) LIMIT 1
DELETE FROM "tra_store_operations" WHERE "tra_store_operations"."graph_id" = $1
### clearGraphPreservingContributionMaterializations: fulfilled
SET LOCAL typegraph.transaction_marker = '<hex>'
DELETE FROM "tra_fulltext" WHERE "graph_id" = $1
SELECT c.relname AS table_name FROM pg_catalog.pg_class AS c WHERE c.relname = $1 AND c.relkind IN ('r', 'p', 'v', 'm', 'f') AND pg_catalog.pg_table_is_visible(c.oid) LIMIT 1
DELETE FROM "tra_recorded_identity_assertions" WHERE "tra_recorded_identity_assertions"."graph_id" = $1
SELECT c.relname AS table_name FROM pg_catalog.pg_class AS c WHERE c.relname = $1 AND c.relkind IN ('r', 'p', 'v', 'm', 'f') AND pg_catalog.pg_table_is_visible(c.oid) LIMIT 1
DELETE FROM "tra_recorded_edges" WHERE "tra_recorded_edges"."graph_id" = $1
SELECT c.relname AS table_name FROM pg_catalog.pg_class AS c WHERE c.relname = $1 AND c.relkind IN ('r', 'p', 'v', 'm', 'f') AND pg_catalog.pg_table_is_visible(c.oid) LIMIT 1
DELETE FROM "tra_recorded_nodes" WHERE "tra_recorded_nodes"."graph_id" = $1
SELECT c.relname AS table_name FROM pg_catalog.pg_class AS c WHERE c.relname = $1 AND c.relkind IN ('r', 'p', 'v', 'm', 'f') AND pg_catalog.pg_table_is_visible(c.oid) LIMIT 1
DELETE FROM "tra_recorded_clock" WHERE "tra_recorded_clock"."graph_id" = $1
SELECT c.relname AS table_name FROM pg_catalog.pg_class AS c WHERE c.relname = $1 AND c.relkind IN ('r', 'p', 'v', 'm', 'f') AND pg_catalog.pg_table_is_visible(c.oid) LIMIT 1
DELETE FROM "tra_identity_transition_retention" WHERE "tra_identity_transition_retention"."graph_id" = $1
SELECT c.relname AS table_name FROM pg_catalog.pg_class AS c WHERE c.relname = $1 AND c.relkind IN ('r', 'p', 'v', 'm', 'f') AND pg_catalog.pg_table_is_visible(c.oid) LIMIT 1
DELETE FROM "tra_identity_transitions" WHERE "tra_identity_transitions"."graph_id" = $1
SELECT c.relname AS table_name FROM pg_catalog.pg_class AS c WHERE c.relname = $1 AND c.relkind IN ('r', 'p', 'v', 'm', 'f') AND pg_catalog.pg_table_is_visible(c.oid) LIMIT 1
DELETE FROM "tra_identity_separation" WHERE "tra_identity_separation"."graph_id" = $1
SELECT c.relname AS table_name FROM pg_catalog.pg_class AS c WHERE c.relname = $1 AND c.relkind IN ('r', 'p', 'v', 'm', 'f') AND pg_catalog.pg_table_is_visible(c.oid) LIMIT 1
DELETE FROM "tra_identity_closure" WHERE "tra_identity_closure"."graph_id" = $1
SELECT c.relname AS table_name FROM pg_catalog.pg_class AS c WHERE c.relname = $1 AND c.relkind IN ('r', 'p', 'v', 'm', 'f') AND pg_catalog.pg_table_is_visible(c.oid) LIMIT 1
DELETE FROM "tra_identity_assertions" WHERE "tra_identity_assertions"."graph_id" = $1
DELETE FROM "tra_uniques" WHERE "tra_uniques"."graph_id" = $1
SELECT c.relname AS table_name FROM pg_catalog.pg_class AS c WHERE c.relname = $1 AND c.relkind IN ('r', 'p', 'v', 'm', 'f') AND pg_catalog.pg_table_is_visible(c.oid) LIMIT 1
DELETE FROM "tra_edge_claims" WHERE "tra_edge_claims"."graph_id" = $1
DELETE FROM "tra_nodes" WHERE "tra_nodes"."graph_id" = $1
DELETE FROM "tra_edges" WHERE "tra_edges"."graph_id" = $1
SELECT c.relname AS table_name FROM pg_catalog.pg_class AS c WHERE c.relname = $1 AND c.relkind IN ('r', 'p', 'v', 'm', 'f') AND pg_catalog.pg_table_is_visible(c.oid) LIMIT 1
DELETE FROM "tra_revision_changes" WHERE "tra_revision_changes"."graph_id" = $1
DELETE FROM "tra_index_materializations" WHERE "tra_index_materializations"."graph_id" = $1
DELETE FROM "tra_kind_removals" WHERE "tra_kind_removals"."graph_id" = $1
DELETE FROM "tra_reconciliation_markers" WHERE "tra_reconciliation_markers"."graph_id" = $1
DELETE FROM "tra_schema_versions" WHERE "tra_schema_versions"."graph_id" = $1
SELECT c.relname AS table_name FROM pg_catalog.pg_class AS c WHERE c.relname = $1 AND c.relkind IN ('r', 'p', 'v', 'm', 'f') AND pg_catalog.pg_table_is_visible(c.oid) LIMIT 1
DELETE FROM "tra_revision_origins" WHERE "tra_revision_origins"."graph_id" = $1
SELECT c.relname AS table_name FROM pg_catalog.pg_class AS c WHERE c.relname = $1 AND c.relkind IN ('r', 'p', 'v', 'm', 'f') AND pg_catalog.pg_table_is_visible(c.oid) LIMIT 1
DELETE FROM "tra_recorded_anchors" WHERE "tra_recorded_anchors"."graph_id" = $1
SELECT c.relname AS table_name FROM pg_catalog.pg_class AS c WHERE c.relname = $1 AND c.relkind IN ('r', 'p', 'v', 'm', 'f') AND pg_catalog.pg_table_is_visible(c.oid) LIMIT 1
DELETE FROM "tra_store_operations" WHERE "tra_store_operations"."graph_id" = $1
