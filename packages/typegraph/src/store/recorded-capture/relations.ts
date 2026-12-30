import {
  type EdgeRow,
  type NodeRow,
  rowPropsToJsonText,
} from "../../backend/types";
import { RECORDED_MAX_REVISION } from "../../core/temporal";
import { ConfigurationError } from "../../errors";
import { type IdentityAssertionStorageRow } from "../../identity/storage-types";
import { IDENTITY_TRANSITION_COLUMN_NAMES } from "../../identity/transition-log";
import { type SqlSchema } from "../../query/compiler/schema";
import { sql, type SqlFragment } from "../../query/sql-fragment";
import { asCompiledReadRowsSql } from "../../query/sql-intent";
import { generateId } from "../../utils/id";
import type { OperationBackend } from "../operation-scope";

export type RecordedOperation = "create" | "update" | "delete";

/**
 * Whether TypeGraph captures recorded history for `graphId`, read as a fact
 * of the database on `session` — the one owner of that question for a write
 * no Store drives (a standalone schema commit), which has no `history`
 * option to consult.
 *
 * The evidence is a recorded node row for the graph: every TypeGraph-captured
 * write lands one, and nothing else does. The recorded clock is not
 * evidence — revision tracking without history advances the same clock row.
 * A graph that captures history but has not captured a node yet owns no
 * identity membership or assertion a schema commit could change, so reading
 * it as not capturing loses nothing. Engine-native recorded time never
 * populates these relations, so its graphs read as not capturing, matching
 * the transition log's own refusal under that ownership.
 */
export async function graphCapturesRecordedHistory(
  session: Pick<OperationBackend, "execute">,
  schema: SqlSchema,
  graphId: string,
): Promise<boolean> {
  const rows = await session.execute<Readonly<{ captured: unknown }>>(
    asCompiledReadRowsSql(sql`
      SELECT 1 AS captured
      FROM ${schema.recordedNodesTable}
      WHERE graph_id = ${graphId}
      LIMIT 1
    `),
  );
  return rows.length > 0;
}

/** One history row to open: its id, the live row it records, and why. */
export type RecordedInsert<Row> = Readonly<{
  historyId: string;
  row: Row;
  operation: RecordedOperation;
}>;

/** The after-image half of a {@link RecordedInsert}, before its `op` is known. */
export type RecordedImage<Row> = Omit<RecordedInsert<Row>, "operation">;

/**
 * `meta`, `schema_version`, and `tx_id` are reserved SQL:2011 audit columns of
 * the recorded relations. They are not yet populated by a writer, so every
 * captured row stamps `meta` with this empty object and leaves `schema_version`
 * / `tx_id` NULL; they are carried now so the relation shape is stable when a
 * populator lands.
 */
const RECORDED_HISTORY_META = sql.raw("'{}'");

/**
 * Recorded-relation column order. The same list builds each INSERT's column
 * clause, projects its VALUES tuple through the relation's cell builders, and
 * derives the per-statement chunk size, so adding a column updates all three in
 * lockstep instead of relying on a hand-counted bind-parameter count.
 */
export const RECORDED_NODE_COLUMNS = [
  "history_id",
  "graph_id",
  "kind",
  "id",
  "props",
  "version",
  "valid_from",
  "valid_to",
  "created_at",
  "updated_at",
  "deleted_at",
  "recorded_from",
  "recorded_to",
  "op",
  "schema_version",
  "tx_id",
  "meta",
] as const;

export const RECORDED_EDGE_COLUMNS = [
  "history_id",
  "graph_id",
  "id",
  "kind",
  "from_kind",
  "from_id",
  "to_kind",
  "to_id",
  "props",
  "valid_from",
  "valid_to",
  "created_at",
  "updated_at",
  "deleted_at",
  "recorded_from",
  "recorded_to",
  "op",
  "schema_version",
  "tx_id",
  "meta",
] as const;

/** The recorded identity-assertion relation's columns, same contract. */
const RECORDED_IDENTITY_ASSERTION_COLUMNS = [
  "history_id",
  "graph_id",
  "id",
  "rel",
  "a_kind",
  "a_id",
  "b_kind",
  "b_id",
  "valid_from",
  "valid_to",
  "created_at",
  "updated_at",
  "deleted_at",
  "ended_by_kind",
  "ended_by_id",
  "recorded_from",
  "recorded_to",
  "op",
] as const;

/**
 * Conservative per-statement bound-parameter budget, used only as the fallback
 * when a backend does not advertise `capabilities.maxBindParameters`.
 */
const RECORDED_BIND_PARAM_BUDGET = 900;

export function recordedBindParamBudget(
  target: Pick<OperationBackend, "capabilities">,
): number {
  const budget =
    target.capabilities.maxBindParameters ?? RECORDED_BIND_PARAM_BUDGET;
  if (!Number.isSafeInteger(budget) || budget < 1) {
    throw new ConfigurationError(
      `backend capabilities.maxBindParameters must be a positive integer, got: ${String(budget)}`,
      {
        code: "INVALID_BACKEND_CAPABILITY",
        capability: "maxBindParameters",
        value: budget,
      },
    );
  }
  return budget;
}

/**
 * Rows per recorded INSERT statement: the backend's real bound-parameter ceiling
 * divided by the per-row column count.
 */
function recordedChunkSize(
  target: Pick<OperationBackend, "capabilities">,
  columnCount: number,
): number {
  const budget = recordedBindParamBudget(target);
  return Math.max(1, Math.floor(budget / columnCount));
}

/**
 * Where a recorded column's value comes from. Each recorded relation maps
 * every column to one of these, so a statement that binds the values and one
 * that reads them from another part of itself project the same declaration.
 */
type RecordedCell<Row> =
  /**
   * The after-image, or the history row's own id. Bound per row. `json` marks
   * a value that is already the text of a JSON document.
   */
  | Readonly<{
      source: "image";
      json?: true;
      read: (image: RecordedImage<Row>) => string | number | null;
    }>
  /** The revision the commit allocated. */
  | Readonly<{ source: "revision" }>
  /** The operation, which depends on the interval the commit closed. */
  | Readonly<{ source: "operation" }>
  /** The same SQL in every row. */
  | Readonly<{ source: "constant"; value: SqlFragment }>;

function imageCell<Row>(
  read: (row: Row) => string | number | null | undefined,
): Extract<RecordedCell<Row>, { source: "image" }> {
  // eslint-disable-next-line unicorn/no-null -- a bound SQL NULL keeps one statement text for every row.
  return { source: "image", read: ({ row }) => read(row) ?? null };
}

const SQL_NULL_CELL = {
  source: "constant",
  value: sql.raw("NULL"),
} as const satisfies RecordedCell<never>;

export const OPEN_REVISION_SQL: SqlFragment = sql.raw(
  String(RECORDED_MAX_REVISION),
);

const RECORDED_INTERVAL_CELLS = {
  history_id: { source: "image", read: ({ historyId }) => historyId },
  recorded_from: { source: "revision" },
  recorded_to: { source: "constant", value: OPEN_REVISION_SQL },
  op: { source: "operation" },
} as const satisfies Record<string, RecordedCell<unknown>>;

function recordedCommonCells<Row extends NodeRow | EdgeRow>() {
  return {
    ...RECORDED_INTERVAL_CELLS,
    graph_id: imageCell<Row>((row) => row.graph_id),
    id: imageCell<Row>((row) => row.id),
    kind: imageCell<Row>((row) => row.kind),
    props: {
      ...imageCell<Row>((row) => rowPropsToJsonText(row.props)),
      json: true,
    },
    valid_from: imageCell<Row>((row) => row.valid_from),
    valid_to: imageCell<Row>((row) => row.valid_to),
    created_at: imageCell<Row>((row) => row.created_at),
    updated_at: imageCell<Row>((row) => row.updated_at),
    deleted_at: imageCell<Row>((row) => row.deleted_at),
    schema_version: SQL_NULL_CELL,
    tx_id: SQL_NULL_CELL,
    meta: { source: "constant", value: RECORDED_HISTORY_META },
  } as const satisfies Record<string, RecordedCell<Row>>;
}

/**
 * One recorded relation: its table, its columns in declaration order, and the
 * columns that name an entity beside `graph_id`. A node id is unique within
 * its kind; an edge or assertion id is unique within the graph.
 * `indexedKeyColumns` are the columns the relation's `entity_idx` holds
 * between `graph_id` and the revisions, which reach one entity's intervals.
 */
export type RecordedRelation<Row> = Readonly<{
  name: "nodes" | "edges" | "identity";
  table: (schema: SqlSchema) => SqlFragment;
  columns: readonly (readonly [column: string, cell: RecordedCell<Row>])[];
  keyColumns: readonly ("kind" | "id")[];
  indexedKeyColumns: readonly ("kind" | "id")[];
}>;

function recordedColumns<Row, Column extends string>(
  columns: readonly Column[],
  cells: Readonly<Record<Column, RecordedCell<Row>>>,
): RecordedRelation<Row>["columns"] {
  return columns.map((column) => [column, cells[column]] as const);
}

export const RECORDED_NODES: RecordedRelation<NodeRow> = {
  name: "nodes",
  table: (schema) => schema.recordedNodesTable,
  columns: recordedColumns(RECORDED_NODE_COLUMNS, {
    ...recordedCommonCells<NodeRow>(),
    version: imageCell((row) => row.version),
  }),
  keyColumns: ["kind", "id"],
  indexedKeyColumns: ["kind", "id"],
};

export const RECORDED_EDGES: RecordedRelation<EdgeRow> = {
  name: "edges",
  table: (schema) => schema.recordedEdgesTable,
  columns: recordedColumns(RECORDED_EDGE_COLUMNS, {
    ...recordedCommonCells<EdgeRow>(),
    from_kind: imageCell((row) => row.from_kind),
    from_id: imageCell((row) => row.from_id),
    to_kind: imageCell((row) => row.to_kind),
    to_id: imageCell((row) => row.to_id),
  }),
  keyColumns: ["id"],
  indexedKeyColumns: ["kind", "id"],
};

/**
 * The fallback after-image read is an un-normalized row, so a nullable column
 * can arrive as SQL `null` rather than `undefined`; {@link imageCell} covers
 * both.
 */
export const RECORDED_IDENTITY_ASSERTIONS: RecordedRelation<IdentityAssertionStorageRow> =
  {
    name: "identity",
    table: (schema) => schema.recordedIdentityAssertionsTable,
    columns: recordedColumns(RECORDED_IDENTITY_ASSERTION_COLUMNS, {
      ...RECORDED_INTERVAL_CELLS,
      graph_id: imageCell((row) => row.graph_id),
      id: imageCell((row) => row.id),
      rel: imageCell((row) => row.rel),
      a_kind: imageCell((row) => row.a_kind),
      a_id: imageCell((row) => row.a_id),
      b_kind: imageCell((row) => row.b_kind),
      b_id: imageCell((row) => row.b_id),
      valid_from: imageCell((row) => row.valid_from),
      valid_to: imageCell((row) => row.valid_to),
      created_at: imageCell((row) => row.created_at),
      updated_at: imageCell((row) => row.updated_at),
      deleted_at: imageCell((row) => row.deleted_at),
      ended_by_kind: imageCell((row) => row.ended_by_kind),
      ended_by_id: imageCell((row) => row.ended_by_id),
    }),
    keyColumns: ["id"],
    indexedKeyColumns: ["id"],
  };

export function recordedNodeChunkSize(target: OperationBackend): number {
  return recordedChunkSize(target, RECORDED_NODE_COLUMNS.length);
}

export function recordedEdgeChunkSize(target: OperationBackend): number {
  return recordedChunkSize(target, RECORDED_EDGE_COLUMNS.length);
}

export function recordedIdentityAssertionChunkSize(
  target: OperationBackend,
): number {
  return recordedChunkSize(target, RECORDED_IDENTITY_ASSERTION_COLUMNS.length);
}

export function recordedIdentityTransitionChunkSize(
  target: OperationBackend,
): number {
  return recordedChunkSize(target, IDENTITY_TRANSITION_COLUMN_NAMES.length);
}

/** The history rows a commit opens, each under its own new id. */
export function recordedImage<Row>(row: Row): RecordedImage<Row> {
  return { historyId: generateId(), row };
}
