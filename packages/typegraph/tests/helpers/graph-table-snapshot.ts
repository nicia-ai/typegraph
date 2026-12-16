/**
 * Content snapshots of every graph-scoped relation a backend has, for tests
 * that prove a call left the database byte-identical or name the rows it
 * changed.
 *
 * The relations are found from the database catalog: every table in the
 * current schema with a `graph_id` column, minus the schema-version and
 * template relations, which a write never touches and whose rows embed the
 * graph id and install time.
 */
import type { GraphBackend } from "../../src";
import { type CompiledRowsSql, sql } from "../../src/backend";

/** What a snapshot reads through: a backend or any transaction on one. */
export type SnapshotReader = Pick<GraphBackend, "execute" | "dialect">;

export type TableRows = Readonly<Record<string, readonly string[]>>;

const TIMESTAMP_TEXT = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}/;

/**
 * How a snapshot reads timestamps. `masked` replaces them, so rows written at
 * different instants compare equal; `exact` keeps them, so a rewrite that only
 * refreshes `updated_at` is a difference.
 */
export type TimestampMode = "masked" | "exact";

function rowsQuery(fragment: ReturnType<typeof sql>): CompiledRowsSql {
  return fragment as CompiledRowsSql;
}

function normalizeCell(value: unknown, timestamps: TimestampMode): unknown {
  if (value instanceof Date)
    return timestamps === "masked" ? "<ts>" : value.toISOString();
  if (
    timestamps === "masked" &&
    typeof value === "string" &&
    TIMESTAMP_TEXT.test(value)
  )
    return "<ts>";
  if (typeof value === "bigint") return value.toString();
  if (value instanceof Uint8Array) return Buffer.from(value).toString("hex");
  return value;
}

/**
 * Columns whose value is a random surrogate by construction: a revision
 * journal's `entry_id`, a recorded history row's `history_id`, and the
 * revision `origin` a history graph mints once. Two runs that journal or
 * record the same changes differ only there.
 */
const RANDOM_SURROGATE_COLUMNS: ReadonlySet<string> = new Set([
  "entry_id",
  "history_id",
  "origin",
]);

function normalizeRow(
  row: Readonly<Record<string, unknown>>,
  timestamps: TimestampMode,
): string {
  const entries = Object.keys(row)
    .filter((column) => column !== "graph_id")
    .toSorted()
    .map(
      (column) =>
        [
          column,
          RANDOM_SURROGATE_COLUMNS.has(column) ? "<surrogate>" : (
            normalizeCell(row[column], timestamps)
          ),
        ] as const,
    );
  return JSON.stringify(Object.fromEntries(entries));
}

/** Relations the schema manager owns; a write never touches them. */
const SCHEMA_LIFECYCLE_TABLE = /(?:schema_versions|graph_templates)$/u;

const presentTables = new WeakMap<SnapshotReader, Promise<readonly string[]>>();

async function catalogTables(
  backend: SnapshotReader,
): Promise<readonly string[]> {
  const rows =
    backend.dialect === "sqlite" ?
      await backend.execute<Readonly<{ name: string }>>(
        rowsQuery(
          sql`SELECT m.name AS name FROM sqlite_master m WHERE m.type = 'table' AND EXISTS (SELECT 1 FROM pragma_table_info(m.name) p WHERE p.name = 'graph_id')`,
        ),
      )
    : await backend.execute<Readonly<{ name: string }>>(
        rowsQuery(
          sql`SELECT c.table_name AS name FROM information_schema.columns c JOIN information_schema.tables t ON t.table_schema = c.table_schema AND t.table_name = c.table_name WHERE c.table_schema = current_schema() AND c.column_name = 'graph_id' AND t.table_type = 'BASE TABLE'`,
        ),
      );
  return rows
    .map((row) => row.name)
    .filter((name) => !SCHEMA_LIFECYCLE_TABLE.test(name))
    .toSorted();
}

function tablesOf(backend: SnapshotReader): Promise<readonly string[]> {
  const known = presentTables.get(backend);
  if (known !== undefined) return known;
  const found = catalogTables(backend);
  presentTables.set(backend, found);
  return found;
}

async function graphScopedRows(
  backend: SnapshotReader,
  table: string,
  graphId: string,
): Promise<readonly Readonly<Record<string, unknown>>[]> {
  return backend.execute<Readonly<Record<string, unknown>>>(
    rowsQuery(
      sql`SELECT * FROM ${sql.identifier(table)} WHERE graph_id = ${graphId}`,
    ),
  );
}

/**
 * `reader`'s view of every graph-scoped relation. `tableSource` finds the
 * relations once and defaults to `reader`; a transaction passes its root, so
 * the catalog is read outside it.
 */
export async function snapshotGraphTables(
  reader: SnapshotReader,
  graphId: string,
  options: Readonly<{
    tableSource?: SnapshotReader;
    timestamps?: TimestampMode;
  }> = {},
): Promise<TableRows> {
  const timestamps = options.timestamps ?? "masked";
  const rows: Record<string, readonly string[]> = {};
  for (const table of await tablesOf(options.tableSource ?? reader)) {
    const tableRows = await graphScopedRows(reader, table, graphId);
    if (tableRows.length > 0) {
      rows[table] = tableRows
        .map((row) => normalizeRow(row, timestamps))
        .toSorted();
    }
  }
  return rows;
}

export function tableDiff(
  expected: TableRows,
  actual: TableRows,
): readonly string[] {
  const lines: string[] = [];
  for (const table of new Set([
    ...Object.keys(expected),
    ...Object.keys(actual),
  ])) {
    const left = expected[table] ?? [];
    const right = actual[table] ?? [];
    const remaining = [...right];
    for (const row of left) {
      const index = remaining.indexOf(row);
      if (index === -1) lines.push(`    - ${table} ${row}`);
      else remaining.splice(index, 1);
    }
    for (const row of remaining) lines.push(`    + ${table} ${row}`);
  }
  return lines;
}

export function sameRows(expected: TableRows, actual: TableRows): boolean {
  return tableDiff(expected, actual).length === 0;
}
