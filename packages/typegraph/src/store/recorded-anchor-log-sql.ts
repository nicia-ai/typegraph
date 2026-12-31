import { recordedAnchorOrigin } from "../query/compiler/recorded-origin";
import { recordedAnchorsTable, type SqlSchema } from "../query/compiler/schema";
import { sql, type SqlFragment } from "../query/sql-fragment";

export function recordedAnchorScope(
  schema: SqlSchema,
  graphId: string,
  origin?: string,
): SqlFragment {
  return sql`anchors.graph_id=${graphId} AND anchors.origin=${origin ?? recordedAnchorOrigin(schema, graphId)}`;
}

/** Both resolution and pruning choose exactly this deterministic indexed candidate. */
export function recordedAnchorCandidate(
  schema: SqlSchema,
  graphId: string,
  wallTime: string,
): SqlFragment {
  return sql`
    SELECT anchors.origin, anchors.revision, anchors.recorded_at
    FROM ${recordedAnchorsTable(schema)} anchors
    WHERE ${recordedAnchorScope(schema, graphId)} AND anchors.recorded_at <= ${wallTime}
    ORDER BY anchors.recorded_at DESC, anchors.revision DESC LIMIT 1
  `;
}
