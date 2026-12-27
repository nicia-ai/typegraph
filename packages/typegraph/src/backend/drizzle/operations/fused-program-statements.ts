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
import { type Tables } from "./shared";
import { statementRelationNames } from "./statement-relation-names";

/**
 * Whether the engine runs an `INSERT`, `UPDATE` or `DELETE` as a member of a
 * `WITH` clause, to completion and exactly once, whatever reads it. SQLite's
 * grammar has no such statement.
 */
export const DIALECT_WRITES_IN_CTE = {
  postgres: true,
  sqlite: false,
} satisfies Record<SqlDialect, boolean>;

/**
 * `write` (which returns its rows), then an assertion over those rows (which
 * raises when they are not the complete set it expects), returning the rows.
 * `assertion` is given the relation that holds them. `relations` are the
 * definitions both may read, so what the write is given and what the assertion
 * expects is bound once.
 */
export function verifiedWriteStatement(
  tables: Tables,
  relations: readonly SQL[],
  write: SQL,
  assertion: (writtenRows: SQL) => SQL,
): SQL {
  const names = statementRelationNames(tables, [
    "tg_written_rows",
    "tg_write_assertion",
  ]);
  const written = sql`${sql.identifier(names.tg_written_rows)}`;
  return sql`
    WITH ${sql.join(
      [
        ...relations,
        sql`${written} AS (${write})`,
        sql`${sql.identifier(names.tg_write_assertion)} AS (${assertion(written)})`,
      ],
      sql`, `,
    )}
    SELECT * FROM ${written}
  `;
}

/** The one row a {@link fencedDeleteStatement} returns. */
export type FencedDeleteRow = Readonly<{
  affected_count: number;
  fence_matched: boolean;
}>;

/**
 * `deletion` (which returns the ids it deleted), with whether the schema
 * `fenceProbe` still matched, which tells a delete that found nothing from one
 * its fence refused.
 */
export function fencedDeleteStatement(
  tables: Tables,
  deletion: SQL,
  fenceProbe: SQL,
): SQL {
  const names = statementRelationNames(tables, [
    "tg_deleted_rows",
    "tg_fence_probe",
  ]);
  const deleted = sql.identifier(names.tg_deleted_rows);
  const probe = sql.identifier(names.tg_fence_probe);
  return sql`
    WITH ${deleted} AS (${deletion}), ${probe} AS (${fenceProbe})
    SELECT
      CAST((SELECT COUNT(*) FROM ${deleted}) AS integer) AS "affected_count",
      EXISTS (SELECT 1 FROM ${probe}) AS "fence_matched"
  `;
}
