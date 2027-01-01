/**
 * The erasure floor of a graph's recorded history: the revision of the latest
 * commit that removed recorded rows, or `undefined` when none did.
 *
 * What an erasure removes leaves no trace in the rows that stay: a revision
 * that also wrote another row still has a row. So history that starts below
 * the floor cannot be proven whole, and history that starts at the floor or
 * above it is unaffected. Every consumer that reasons from recorded history
 * asks this module instead of comparing revisions itself.
 *
 * The protocol is modeled in `specs/HistoryErasure.tla`. A statement that runs
 * without the graph lock reads the floor beside its rows, in one snapshot
 * ({@link recordedHistoryMarkRelation}): a floor read by an earlier statement
 * says nothing about an erasure that commits between the two.
 */
import { RECORDED_ERASURE_FLOOR_COLUMN } from "../../backend/recorded-storage";
import { asRecordedInstant, parseRecordedInstant } from "../../core/temporal";
import { ConfigurationError } from "../../errors";
import { type SqlSchema } from "../../query/compiler/schema";
import { sql, type SqlFragment } from "../../query/sql-fragment";

/** The revision an erasure committed at, and its allocation time. */
export type ErasureFloor = Readonly<{ revision: number; recordedAt: string }>;

/** The graph's history as one statement saw it. */
export type RecordedHistoryMark = Readonly<{
  /** The graph's revision origin, which `clear()` retires with its history. */
  origin: string | undefined;
  erasureFloor: ErasureFloor | undefined;
}>;

/** The columns {@link recordedHistoryMarkRelation} adds to a row. */
export type RecordedHistoryMarkRow = Readonly<{
  history_origin: unknown;
  history_erasure_floor: unknown;
}>;

/**
 * The graph's stored floor as a scalar subquery.
 *
 * The column exists from base schema 10 on. A database that has not adopted it
 * holds no erasure, so it reads as NULL there: the inner query's column name
 * falls back to the outer relation's when the clock relation has no such
 * column, on every engine that resolves correlated names.
 */
export function recordedErasureFloorValue(
  schema: SqlSchema,
  graphId: string,
): SqlFragment {
  const column = sql.identifier(RECORDED_ERASURE_FLOOR_COLUMN);
  return sql`
    (
        SELECT (SELECT ${column} FROM ${schema.recordedClockTable} WHERE graph_id = ${graphId})
        FROM (SELECT CAST(NULL AS TEXT) AS ${column}) AS without_erasure_floor
      )
  `;
}

/**
 * One row that carries the graph's {@link RecordedHistoryMark}. A statement
 * joins its own rows to it, so an empty answer carries the mark as well.
 */
export function recordedHistoryMarkRelation(
  schema: SqlSchema,
  graphId: string,
): SqlFragment {
  return sql`
    (
        SELECT
          (SELECT origin FROM ${schema.revisionOriginsTable} WHERE graph_id = ${graphId}) AS history_origin,
          ${recordedErasureFloorValue(schema, graphId)} AS history_erasure_floor
      )
  `;
}

/** The mark a row of {@link recordedHistoryMarkRelation} carries. */
export function recordedHistoryMarkOf(
  row: RecordedHistoryMarkRow | undefined,
  graphId: string,
): RecordedHistoryMark {
  const origin = row?.history_origin;
  return {
    origin: typeof origin === "string" ? origin : undefined,
    erasureFloor: decodeErasureFloor(row?.history_erasure_floor, graphId),
  };
}

/**
 * The floor a stored column value holds: the erasing commit's instant without
 * an owner (`r1:`), as `createRecordedInstant` writes it. A malformed value is
 * refused.
 */
export function decodeErasureFloor(
  value: unknown,
  graphId: string,
): ErasureFloor | undefined {
  if (value === undefined || value === null) return undefined;
  try {
    if (typeof value !== "string") throw new TypeError("Expected text");
    const parts = parseRecordedInstant(asRecordedInstant(value));
    if (parts.kind !== "typegraph")
      throw new TypeError("Expected a TypeGraph recorded instant");
    return { revision: parts.revision, recordedAt: parts.recordedAt };
  } catch (error) {
    throw new ConfigurationError(
      "Recorded erasure floor storage is invalid.",
      { code: "RECORDED_ERASURE_FLOOR_INVALID", graphId },
      { cause: error },
    );
  }
}

/**
 * THE decision whether recorded rows an answer from `revision` needs may have
 * been erased. An erasure removes rows up to its own revision, so an anchor at
 * the floor is whole.
 */
export function precedesErasureFloor(
  revision: number,
  erasureFloor: ErasureFloor | undefined,
): boolean {
  return erasureFloor !== undefined && revision < erasureFloor.revision;
}

/**
 * THE decision whether the history a statement read can still be held against
 * `anchor`: it is the history of the anchor's origin, and no erasure removed
 * rows since the anchor. The floor is stored with its origin's clock, so a
 * cleared graph has neither, and only the origin tells the two apart.
 */
export function historyReachesAnchor(
  mark: RecordedHistoryMark,
  anchor: Readonly<{ origin: string; revision: number }>,
): boolean {
  return (
    mark.origin === anchor.origin &&
    !precedesErasureFloor(anchor.revision, mark.erasureFloor)
  );
}
