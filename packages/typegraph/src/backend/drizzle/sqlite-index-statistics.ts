/**
 * Starting planner statistics for the SQLite entity relations.
 *
 * Without statistics SQLite guesses that every indexed equality leaves about
 * ten rows, however few distinct values the column has. It then prefers an
 * index that already returns rows in the requested order over the one that
 * seeks an edge by its endpoint, so reading one node's edges reads every edge
 * of the kind. TypeGraph knows what its columns mean, so it declares their
 * selectivity in `sqlite_stat1`, the table `ANALYZE` itself writes and SQLite
 * documents as application-writable for this purpose.
 *
 * The declaration covers every index a relation physically has, because one
 * left out keeps SQLite's guess and competes on it: an index an earlier
 * release created, or one the graph declares. It only fills a gap: a relation
 * that has any measured or declared statistics is left alone. PostgreSQL
 * needs no counterpart, since autovacuum measures its tables as they grow.
 */
import { getTableName } from "drizzle-orm";

import type { SqliteTables } from "./schema/sqlite";

/** The relation size the estimates describe. Only their ratios steer a plan. */
const ESTIMATED_ROWS = 1_000_000;

/**
 * The most rows expected to share one value of a column. A column not listed
 * is assumed not to narrow a search at all. The soft-delete and validity
 * columns are left out on purpose: they are NULL on most rows, so a search
 * for that NULL finds them all.
 */
const ESTIMATED_ROWS_PER_VALUE = {
  history_id: 1,
  // One live row per id; a recorded relation holds a few versions of it.
  id: 4,
  from_id: 20,
  to_id: 20,
  created_at: 10,
  recorded_from: 10,
  from_kind: ESTIMATED_ROWS / 5,
  to_kind: ESTIMATED_ROWS / 5,
  kind: ESTIMATED_ROWS / 10,
} as const satisfies Readonly<Record<string, number>>;

/**
 * The rows expected to share one value of an indexed expression: a property
 * the graph declared an index on because it searches by it.
 */
const ESTIMATED_ROWS_PER_EXPRESSION = 100;

/** What `pragma_index_info` reports as the column number of an expression. */
const EXPRESSION_COLUMN = -2;

function sqlText(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

function entityRelationNames(tables: SqliteTables): readonly string[] {
  return [
    tables.nodes,
    tables.edges,
    tables.recordedNodes,
    tables.recordedEdges,
  ].map((table) => sqlText(getTableName(table)));
}

/**
 * Selects the entity relations that exist and have no statistics. It fails
 * with a missing table while the database has no `sqlite_stat1` at all.
 */
export function sqliteRelationsWithoutStatisticsSql(
  tables: SqliteTables,
): string {
  return `SELECT name FROM sqlite_schema WHERE type = 'table'
  AND name IN (${entityRelationNames(tables).join(", ")})
  AND name NOT IN (SELECT tbl FROM sqlite_stat1)`;
}

/**
 * The statements that declare statistics for every entity relation lacking
 * them, in the order to run them. Repeating them changes nothing.
 *
 * `ANALYZE sqlite_schema` measures no table. The first one creates
 * `sqlite_stat1`, which no DDL can; the last loads the rows into the
 * connection, which otherwise reads them only when it opens the database.
 *
 * An index's `stat` is the relation's rows followed by the rows expected to
 * share each longer prefix of its key: the least any of the prefix's columns
 * leaves, and one row for the whole key of a unique index.
 */
export function generateSqliteIndexStatisticsSql(
  tables: SqliteTables,
): readonly string[] {
  const selectivity = Object.entries(ESTIMATED_ROWS_PER_VALUE).map(
    ([column, rows]) => `(${sqlText(column)}, ${rows})`,
  );
  return [
    "ANALYZE sqlite_schema;",
    `INSERT INTO sqlite_stat1 (tbl, idx, stat)
WITH selectivity(name, matches) AS (VALUES ${selectivity.join(", ")}),
key_column AS (
  SELECT relation.name AS tbl, list.name AS idx, info.seqno,
    list."unique" AND NOT list.partial AND info.seqno = max(info.seqno) OVER (
      PARTITION BY relation.name, list.name
    ) AS completes_unique_key,
    min(CASE info.cid WHEN ${EXPRESSION_COLUMN} THEN ${ESTIMATED_ROWS_PER_EXPRESSION}
      ELSE coalesce(selectivity.matches, ${ESTIMATED_ROWS}) END
    ) OVER (
      PARTITION BY relation.name, list.name ORDER BY info.seqno
    ) AS matches
  FROM sqlite_schema AS relation
  JOIN pragma_index_list(relation.name) AS list
  JOIN pragma_index_info(list.name) AS info
  LEFT JOIN selectivity ON selectivity.name = info.name
  WHERE relation.type = 'table'
    AND relation.name IN (${entityRelationNames(tables).join(", ")})
    AND relation.name NOT IN (SELECT tbl FROM sqlite_stat1)
)
SELECT tbl, idx, '${ESTIMATED_ROWS} ' || group_concat(
  CASE WHEN completes_unique_key THEN 1 ELSE matches END, ' '
)
FROM (SELECT * FROM key_column ORDER BY tbl, idx, seqno)
GROUP BY tbl, idx;`,
    "ANALYZE sqlite_schema;",
  ];
}
