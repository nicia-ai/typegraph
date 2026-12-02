/**
 * Content snapshots of every graph-scoped relation a backend has, for tests
 * that prove a call left the database byte-identical or name the rows it
 * changed (`write-fault-injection.ts`, `no-change-receipts.ts`).
 */
import type { GraphBackend } from "../../src";

/** What a snapshot reads through: a backend or any transaction on one. */
export type SnapshotReader = Pick<GraphBackend, "execute" | "tableNames">;
import { createSqlSchema } from "../../src/query/compiler/schema";
import { sql } from "../../src/query/sql-fragment";
import { asCompiledRowsSql } from "../../src/query/sql-intent";

export type TableRows = Readonly<Record<string, readonly string[]>>;

const TIMESTAMP_TEXT = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}/;

/**
 * How a snapshot reads timestamps. `masked` replaces them, so rows written at
 * different instants compare equal; `exact` keeps them, so a rewrite that only
 * refreshes `updated_at` is a difference.
 */
export type TimestampMode = "masked" | "exact";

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
  return value;
}

/**
 * Columns whose value is a random surrogate by construction: the revision
 * journal's `entry_id` (`randomblob` on SQLite, `md5(random() ...)` on
 * PostgreSQL), a recorded history row's `history_id`, and the revision
 * `origin` a history graph mints once. Two runs that journal or record the
 * same changes differ only there.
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

/**
 * Relations the schema manager owns. A write never touches them, and their
 * rows embed the graph id and install time.
 */
const SCHEMA_LIFECYCLE_TABLES: ReadonlySet<string> = new Set([
  "schemaVersions",
  "baseSchemaVersions",
  "graphTemplates",
]);

/** The graph-scoped relations a lane backend has, found once per backend. */
const presentTables = new WeakMap<SnapshotReader, Promise<readonly string[]>>();

async function graphScopedRows(
  backend: SnapshotReader,
  table: string,
  graphId: string,
): Promise<readonly Readonly<Record<string, unknown>>[]> {
  return backend.execute<Readonly<Record<string, unknown>>>(
    asCompiledRowsSql(
      sql`SELECT * FROM ${sql.identifier(table)} WHERE graph_id = ${graphId}`,
    ),
  );
}

function tablesOf(backend: SnapshotReader): Promise<readonly string[]> {
  const known = presentTables.get(backend);
  if (known !== undefined) return known;
  const found = (async () => {
    const tables = createSqlSchema(backend.tableNames).tables as Readonly<
      Record<string, string>
    >;
    const names = [
      ...new Set(
        Object.entries(tables)
          .filter(([logical]) => !SCHEMA_LIFECYCLE_TABLES.has(logical))
          .map(([, physical]) => physical),
      ),
    ];
    const present: string[] = [];
    for (const name of names) {
      try {
        await graphScopedRows(backend, name, "write-fault-table-probe");
        present.push(name);
      } catch {
        // Not provisioned on this backend, or not graph-scoped.
      }
    }
    return present;
  })();
  presentTables.set(backend, found);
  return found;
}

/**
 * `reader`'s view of every graph-scoped relation. `tableSource` finds the
 * relations once and defaults to `reader`; a transaction passes its root, since
 * probing for a missing relation inside a PostgreSQL transaction would abort it.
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
