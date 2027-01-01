/**
 * Exact vector search for DoltLite, over the scalar distance functions of its
 * built-in vec1 extension.
 *
 * Embeddings are float32 BLOBs in an ordinary table per `(kind, field)`, so
 * native branches version and merge them like any other row. Every search is a
 * scan: vec1's ANN index is not used, and an ANN index type is refused.
 */
import { registerBundledFrozenStrategyObject } from "../../../backend/bundled-member-trust";
import { type VectorMetric } from "../../../backend/types";
import { ConfigurationError } from "../../../errors";
import { compileRelevanceCandidateOrder } from "../../order";
import { sql, type SqlFragment } from "../../sql-fragment";
import { sqliteDialect } from "../sqlite";
import {
  assertFiniteEmbedding,
  quoteIdentifier,
  VECTOR_CONTRIBUTION_PREFIX,
  vectorDefinedDistanceConditions,
  vectorMinScoreCondition,
  vectorPhysicalName,
  vectorScoreExpression,
  type VectorSlot,
  type VectorStrategy,
} from "../vector-strategy";
import { vectorPageClause } from "./pagination";

const STRATEGY_NAME = "doltlite-vec1-exact";
const BYTES_PER_DIMENSION = Float32Array.BYTES_PER_ELEMENT;

function float32Blob(values: readonly number[], name: string): Uint8Array {
  assertFiniteEmbedding(values, name);
  const floats = new Float32Array(values);
  assertFiniteEmbedding([...floats], `float32 ${name}`);
  return new Uint8Array(floats.buffer);
}

function tableName(graphId: string, kind: string, field: string): string {
  return vectorPhysicalName("tg_vec1", graphId, kind, field);
}

function slotTable(
  slot: Pick<VectorSlot, "graphId" | "nodeKind" | "fieldPath">,
): SqlFragment {
  return sql.identifier(tableName(slot.graphId, slot.nodeKind, slot.fieldPath));
}

function distanceExpression(
  column: SqlFragment,
  queryEmbedding: readonly number[],
  metric: VectorMetric,
): SqlFragment {
  const query = float32Blob(queryEmbedding, "queryEmbedding");
  switch (metric) {
    case "cosine": {
      // A zero vector has no direction, so its cosine distance is NULL on the
      // other SQLite engines. vec1 answers 1, its distance to itself included.
      return sql`CASE WHEN max(vec1_cos_distance(${column}, ${column}), vec1_cos_distance(${query}, ${query})) < 1 THEN vec1_cos_distance(${column}, ${query}) END`;
    }
    case "l2": {
      // vec1 returns the squared distance.
      return sql`sqrt(vec1_l2_distance(${column}, ${query}))`;
    }
    case "inner_product": {
      throw new ConfigurationError(
        "DoltLite vec1 does not support inner_product. Use 'cosine' or 'l2'.",
      );
    }
  }
}

export const doltliteVec1Strategy: VectorStrategy = Object.freeze({
  name: STRATEGY_NAME,
  capabilities: {
    supported: true,
    metrics: ["cosine", "l2"],
    indexTypes: ["none"],
    maxDimensions: 8000,
    filteredApproximateSearch: {
      mode: "filter-pushdown",
      guaranteesFullPage: true,
    },
    searchFrontierTuning: {
      tunable: false,
      reason: "exact vec1 distance scans have no ANN frontier",
    },
    repeatableApproximateSearch: { repeatable: true, holds: "always" },
  },
  tableName,
  searchIsExact: true,

  ownedTables(slot) {
    if (slot.indexType !== "none")
      throw new ConfigurationError(
        `DoltLite vec1 supports exact vector scans only, not index type "${slot.indexType}"; declare the embedding with indexType "none".`,
      );
    const name = tableName(slot.graphId, slot.nodeKind, slot.fieldPath);
    return [
      {
        scope: "graph",
        owner: STRATEGY_NAME,
        logicalName: `${VECTOR_CONTRIBUTION_PREFIX}:${slot.nodeKind}.${slot.fieldPath}`,
        tableName: name,
        runtimeEnsure: true,
        createDdl: [
          `CREATE TABLE IF NOT EXISTS ${quoteIdentifier(name)} (
  node_id TEXT PRIMARY KEY NOT NULL,
  graph_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  embedding BLOB NOT NULL CHECK (length(embedding) = ${slot.dimensions * BYTES_PER_DIMENSION})
)`,
        ],
      },
    ];
  },

  buildUpsert(slot, params, timestamp) {
    return buildUpsertRows(
      slot,
      params.graphId,
      [{ nodeId: params.nodeId, embedding: params.embedding }],
      timestamp,
    );
  },

  buildUpsertBatch(slot, params, timestamp) {
    return buildUpsertRows(slot, params.graphId, params.rows, timestamp);
  },

  buildDelete(slot, params) {
    return buildDeleteRows(slot, params.graphId, [params.nodeId]);
  },

  buildDeleteBatch(slot, params) {
    return buildDeleteRows(slot, params.graphId, params.nodeIds);
  },

  distanceExpression,

  buildSearch(slot, params, candidates) {
    const table = slotTable(slot);
    const nodeId = sql`${table}.node_id`;
    const distance = distanceExpression(
      sql`${table}.embedding`,
      params.queryEmbedding,
      params.metric,
    );
    const conditions: readonly SqlFragment[] = [
      sql`${table}.graph_id = ${params.graphId}`,
      ...vectorDefinedDistanceConditions(distance, params.metric),
      ...(candidates === undefined ? [] : [sql`${nodeId} IN (${candidates})`]),
      ...(params.minScore === undefined ?
        []
      : [vectorMinScoreCondition(distance, params.metric, params.minScore)]),
    ];
    return sql`
      SELECT ${nodeId} AS node_id, ${vectorScoreExpression(distance, params.metric)} AS score
      FROM ${table}
      WHERE ${sql.join([...conditions], sql` AND `)}
      ORDER BY ${compileRelevanceCandidateOrder(distance, "asc", { nodeKind: undefined, nodeId }, sqliteDialect)}
      ${vectorPageClause(params.limit, params.offset)}
    `;
  },

  buildCreateIndex(): SqlFragment | undefined {
    return undefined;
  },

  buildDropIndex(): SqlFragment | undefined {
    return undefined;
  },

  buildDropStorage(slot) {
    return [
      `DROP TABLE IF EXISTS ${quoteIdentifier(tableName(slot.graphId, slot.nodeKind, slot.fieldPath))}`,
    ];
  },
} satisfies VectorStrategy);

registerBundledFrozenStrategyObject("vectorStrategy", doltliteVec1Strategy);

function buildUpsertRows(
  slot: VectorSlot,
  graphId: string,
  rows: readonly Readonly<{ nodeId: string; embedding: readonly number[] }>[],
  timestamp: string,
): readonly SqlFragment[] {
  const values = rows.map(
    (row) =>
      sql`(${row.nodeId}, ${graphId}, ${timestamp}, ${timestamp}, ${float32Blob(row.embedding, "embedding")})`,
  );
  return [
    sql`
      INSERT INTO ${slotTable(slot)} (node_id, graph_id, created_at, updated_at, embedding)
      VALUES ${sql.join(values, sql`, `)}
      ON CONFLICT(node_id) DO UPDATE SET embedding = excluded.embedding, updated_at = excluded.updated_at
    `,
  ];
}

function buildDeleteRows(
  slot: VectorSlot,
  graphId: string,
  nodeIds: readonly string[],
): readonly SqlFragment[] {
  if (nodeIds.length === 0) return [];
  return [
    sql`
      DELETE FROM ${slotTable(slot)}
      WHERE graph_id = ${graphId} AND node_id IN (${sql.join(
        nodeIds.map((nodeId) => sql`${nodeId}`),
        sql`, `,
      )})
    `,
  ];
}
