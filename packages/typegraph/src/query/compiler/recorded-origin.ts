/**
 * How a statement over TypeGraph's recorded relations proves which graph
 * origin its rows belong to: it carries the graph's current origin beside each
 * row, read in the same snapshot as the rows (`specs/RecordedRead.tla`).
 */
import { sql, type SqlFragment } from "../sql-fragment";
import { type RecordedReadBinding, type SqlSchema } from "./schema";

/** In the namespace no user alias or output name can enter. */
const RECORDED_ORIGIN_COLUMN = "__tg_recorded_origin";

/** One owner for the active allocation origin in every read and deletion. */
export function recordedAnchorOrigin(
  schema: SqlSchema,
  graphId: string,
): SqlFragment {
  return sql`(SELECT origin FROM ${schema.revisionOriginsTable} WHERE graph_id=${graphId})`;
}

/**
 * The column an executed statement over `binding` carries its origin in, or
 * `undefined` when it carries none. An external relation's owner is whatever
 * its adapter says, and an engine-native one has no origin.
 */
export function recordedOriginColumn(
  binding: RecordedReadBinding | undefined,
  graphId: string,
): SqlFragment | undefined {
  return binding?.kind === "typegraph-capture" ?
      sql`${recordedAnchorOrigin(binding.schema, graphId)} AS ${sql.identifier(RECORDED_ORIGIN_COLUMN)}`
    : undefined;
}

/** `projection`, followed by the origin column when there is one. */
export function withOriginColumn(
  projection: SqlFragment,
  originColumn: SqlFragment | undefined,
): SqlFragment {
  return originColumn === undefined ? projection : (
      sql`${projection}, ${originColumn}`
    );
}

/** What a result says about the origin its rows were read under. */
export type CarriedRecordedOrigin =
  | Readonly<{ carried: false }>
  | Readonly<{ carried: true; origin: string | undefined }>;

/**
 * Reads the origin a result carries. A result without rows, or of a statement
 * that has no origin column, carries none: only a row that holds the column
 * proves its statement read the origin. Every row holds the same value.
 */
export function carriedRecordedOrigin(
  rows: readonly unknown[],
): CarriedRecordedOrigin {
  const first = rows[0];
  if (
    typeof first !== "object" ||
    first === null ||
    !(RECORDED_ORIGIN_COLUMN in first)
  )
    return { carried: false };
  const origin = first[RECORDED_ORIGIN_COLUMN];
  return {
    carried: true,
    origin: typeof origin === "string" ? origin : undefined,
  };
}
