/**
 * Closed write programs as one statement.
 *
 * An atomic program is a guarded write followed by statements that check it
 * and read what it left. Each costs a round trip on a networked engine, and a
 * program of more than one statement a transaction around them. Where the
 * engine can place a write inside a `WITH`, the write's own `RETURNING` rows
 * feed the check and the result, and the statement is the atomic unit: an
 * error anywhere in it undoes all of it.
 *
 * These compose the statements the program would otherwise send, so each guard
 * and refusal keeps its one spelling.
 */
import { type SQL, sql } from "drizzle-orm";

import type { SqlDialect } from "../../types";

/**
 * Whether the engine runs an `INSERT`, `UPDATE` or `DELETE` as a member of a
 * `WITH` clause, to completion and exactly once, whatever reads it. SQLite's
 * grammar has no such statement.
 */
export const DIALECT_WRITES_IN_CTE = {
  postgres: true,
  sqlite: false,
} satisfies Record<SqlDialect, boolean>;

/** The rows the guarded write of a {@link verifiedWriteStatement} returned. */
export const VERIFIED_WRITE_ROWS = sql`"tg_written_rows"`;

/**
 * `write` (which returns its rows), then `assertion` over
 * {@link VERIFIED_WRITE_ROWS} (which raises when they are not the complete set
 * it expects), returning the rows.
 */
export function verifiedWriteStatement(write: SQL, assertion: SQL): SQL {
  return sql`
    WITH ${VERIFIED_WRITE_ROWS} AS (${write}),
    "tg_write_assertion" AS (${assertion})
    SELECT * FROM ${VERIFIED_WRITE_ROWS}
  `;
}

/** The ids the guarded delete of a {@link fencedDeleteStatement} returned. */
export const FENCED_DELETE_ROWS = sql`"tg_deleted_rows"`;

/** The one row a {@link fencedDeleteStatement} returns. */
export type FencedDeleteRow = Readonly<{
  affected_count: number;
  fence_matched: boolean;
}>;

/**
 * `deletion` (which returns the ids it deleted), then `claimRelease` over
 * {@link FENCED_DELETE_ROWS}, with whether the schema `fenceProbe` still
 * matched, which tells a delete that found nothing from one its fence refused.
 */
export function fencedDeleteStatement(
  deletion: SQL,
  fenceProbe: SQL,
  claimRelease?: SQL,
): SQL {
  return sql`
    WITH ${FENCED_DELETE_ROWS} AS (${deletion})${
      claimRelease === undefined ?
        sql.empty()
      : sql`, "tg_claim_release" AS (${claimRelease})`
    }, "tg_fence_probe" AS (${fenceProbe})
    SELECT
      CAST((SELECT COUNT(*) FROM ${FENCED_DELETE_ROWS}) AS integer) AS "affected_count",
      EXISTS (SELECT 1 FROM "tg_fence_probe") AS "fence_matched"
  `;
}
