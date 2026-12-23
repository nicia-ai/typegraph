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
 * A declaration only fills a gap: a relation that has any measured or
 * declared statistics is left alone. PostgreSQL needs no counterpart, since
 * autovacuum measures its tables as they grow.
 */
import { is, SQL } from "drizzle-orm";
import { getTableConfig, type SQLiteTable } from "drizzle-orm/sqlite-core";

import type { SqliteTables } from "./schema/sqlite";

/** The relation size the estimates describe. Only their ratios steer a plan. */
const ESTIMATED_ROWS = 1_000_000;

/**
 * The most rows expected to share one value of a column. A column not listed
 * is assumed not to narrow a search at all: `deleted_at`, `valid_from` and
 * `valid_to` are NULL on most rows, so a search for that NULL finds them all.
 */
const ESTIMATED_ROWS_PER_VALUE: Readonly<Record<string, number>> = {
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
};

/** One index as the planner sees it: its name and its key columns in order. */
type IndexKey = Readonly<{
  name: string;
  columns: readonly string[];
  unique: boolean;
}>;

function indexColumnName(column: unknown): string {
  // An expression has no name and therefore no declared selectivity.
  return is(column, SQL) ? "" : (column as Readonly<{ name: string }>).name;
}

function indexKeys(table: SQLiteTable): readonly IndexKey[] {
  const { name, indexes, primaryKeys } = getTableConfig(table);
  return [
    // The entity relations declare no other constraint SQLite backs with an
    // automatic index, so the primary key's is always the first.
    ...primaryKeys.slice(0, 1).map((key) => ({
      name: `sqlite_autoindex_${name}_1`,
      columns: key.columns.map((column) => column.name),
      unique: true,
    })),
    ...indexes.map(({ config }) => ({
      name: config.name,
      columns: config.columns.map((column) => indexColumnName(column)),
      unique: config.unique && config.where === undefined,
    })),
  ];
}

/**
 * The `stat` text of one index: the relation's rows, then the rows expected
 * to share each successively longer prefix of its key.
 */
export function estimateIndexStatistics(
  columns: readonly string[],
  unique: boolean,
): string {
  let rows = ESTIMATED_ROWS;
  const prefixes = columns.map((column, index) => {
    rows =
      unique && index === columns.length - 1 ?
        1
      : Math.min(rows, ESTIMATED_ROWS_PER_VALUE[column] ?? rows);
    return rows;
  });
  return [ESTIMATED_ROWS, ...prefixes].join(" ");
}

function sqlText(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

function entityRelations(tables: SqliteTables): readonly SQLiteTable[] {
  return [
    tables.nodes,
    tables.edges,
    tables.recordedNodes,
    tables.recordedEdges,
  ];
}

/**
 * Selects the entity relations that exist and have no statistics. It fails
 * with a missing table while the database has no `sqlite_stat1` at all.
 */
export function sqliteRelationsWithoutStatisticsSql(
  tables: SqliteTables,
): string {
  const names = entityRelations(tables).map((table) =>
    sqlText(getTableConfig(table).name),
  );
  return (
    `SELECT name FROM sqlite_schema WHERE type = 'table' ` +
    `AND name IN (${names.join(", ")}) ` +
    `AND name NOT IN (SELECT tbl FROM sqlite_stat1)`
  );
}

/**
 * The statements that declare statistics for every entity relation lacking
 * them, in the order to run them. Repeating them changes nothing.
 *
 * `ANALYZE sqlite_schema` measures no table. The first one creates
 * `sqlite_stat1`, which no DDL can; the last loads the rows into the
 * connection, which otherwise reads them only when it opens the database.
 */
export function generateSqliteIndexStatisticsSql(
  tables: SqliteTables,
): readonly string[] {
  return [
    "ANALYZE sqlite_schema;",
    ...entityRelations(tables).map((table) => {
      const relation = sqlText(getTableConfig(table).name);
      const rows = indexKeys(table).map(
        (key) =>
          `(${sqlText(key.name)}, ${sqlText(estimateIndexStatistics(key.columns, key.unique))})`,
      );
      return (
        `INSERT INTO sqlite_stat1 (tbl, idx, stat) ` +
        `SELECT ${relation}, column1, column2 FROM (VALUES ${rows.join(", ")}) ` +
        `WHERE EXISTS (SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ${relation}) ` +
        `AND NOT EXISTS (SELECT 1 FROM sqlite_stat1 WHERE tbl = ${relation});`
      );
    }),
    "ANALYZE sqlite_schema;",
  ];
}
