import {
  type BackendFacts,
  dispatch,
  type KeyedSource,
  operationFacts,
  type StatementSource,
} from "../../backend/statements";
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
import { asCompiledSelectSql } from "../../query/sql-intent";
import { generateId } from "../../utils/id";
import type { OperationBackend } from "../operation-scope";
import { executeStatement } from "./guards";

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
  session: KeyedSource<"execute">,
  schema: SqlSchema,
  graphId: string,
): Promise<boolean> {
  const rows = await dispatch<Readonly<{ captured: unknown }>>(
    session,
    "execute",
    asCompiledSelectSql(sql`
      SELECT 1 AS captured
      FROM ${schema.recordedNodesTable}
      WHERE graph_id = ${graphId}
      LIMIT 1
    `),
  );
  return rows.length > 0;
}

export type RecordedInsert<Row> = Readonly<{
  row: Row;
  operation: RecordedOperation;
}>;

/**
 * `meta`, `schema_version`, and `tx_id` are reserved SQL:2011 audit columns of
 * the recorded relations. They are not yet populated by a writer, so every
 * captured row stamps `meta` with this empty object and leaves `schema_version`
 * / `tx_id` NULL; they are carried now so the relation shape is stable when a
 * populator lands.
 */
const RECORDED_HISTORY_META = "{}";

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

const RECORDED_NODE_COLUMN_LIST = sql.raw(RECORDED_NODE_COLUMNS.join(", "));
const RECORDED_EDGE_COLUMN_LIST = sql.raw(RECORDED_EDGE_COLUMNS.join(", "));
const RECORDED_IDENTITY_ASSERTION_COLUMN_LIST = sql.raw(
  RECORDED_IDENTITY_ASSERTION_COLUMNS.join(", "),
);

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
  facts: Pick<BackendFacts, "capabilities">,
  columnCount: number,
): number {
  const budget = recordedBindParamBudget(facts);
  return Math.max(1, Math.floor(budget / columnCount));
}

type RecordedChunkFacts = Pick<BackendFacts, "capabilities">;

function chunkFacts(
  facts: RecordedChunkFacts | KeyedSource<never>,
): RecordedChunkFacts {
  return "capabilities" in facts ? facts : operationFacts(facts);
}

/**
 * Builds one recorded column's value from an after-image row, the commit
 * instant, and the operation. Each recorded relation maps every column name to
 * one of these, so VALUES tuples are derived from the column list.
 */
type RecordedCellBuilder<Row> = (
  row: Row,
  recordedRevision: number,
  operation: RecordedOperation,
) => SqlFragment;

type RecordedCommonColumn =
  | "history_id"
  | "graph_id"
  | "id"
  | "kind"
  | "props"
  | "valid_from"
  | "valid_to"
  | "created_at"
  | "updated_at"
  | "deleted_at"
  | "recorded_from"
  | "recorded_to"
  | "op"
  | "schema_version"
  | "tx_id"
  | "meta";

function sqlNull(value: string | undefined): SqlFragment {
  return value === undefined ? sql.raw("NULL") : sql`${value}`;
}

function recordedCommonCells<Row extends NodeRow | EdgeRow>(): Record<
  RecordedCommonColumn,
  RecordedCellBuilder<Row>
> {
  return {
    history_id: () => sql`${generateId()}`,
    graph_id: (row) => sql`${row.graph_id}`,
    id: (row) => sql`${row.id}`,
    kind: (row) => sql`${row.kind}`,
    props: (row) => sql`${rowPropsToJsonText(row.props)}`,
    valid_from: (row) => sql`${sqlNull(row.valid_from)}`,
    valid_to: (row) => sql`${sqlNull(row.valid_to)}`,
    created_at: (row) => sql`${row.created_at}`,
    updated_at: (row) => sql`${row.updated_at}`,
    deleted_at: (row) => sql`${sqlNull(row.deleted_at)}`,
    recorded_from: (_row, recordedRevision) => sql`${recordedRevision}`,
    recorded_to: () => sql`${RECORDED_MAX_REVISION}`,
    op: (_row, _recordedCommit, operation) => sql`${operation}`,
    schema_version: () => sql`NULL`,
    tx_id: () => sql`NULL`,
    meta: () => sql`${RECORDED_HISTORY_META}`,
  };
}

const recordedNodeCells: Record<
  (typeof RECORDED_NODE_COLUMNS)[number],
  RecordedCellBuilder<NodeRow>
> = {
  ...recordedCommonCells<NodeRow>(),
  version: (row) => sql`${row.version}`,
};

const recordedEdgeCells: Record<
  (typeof RECORDED_EDGE_COLUMNS)[number],
  RecordedCellBuilder<EdgeRow>
> = {
  ...recordedCommonCells<EdgeRow>(),
  from_kind: (row) => sql`${row.from_kind}`,
  from_id: (row) => sql`${row.from_id}`,
  to_kind: (row) => sql`${row.to_kind}`,
  to_id: (row) => sql`${row.to_id}`,
};

/**
 * The identity assertion after-image is a storage row rather than a `NodeRow` /
 * `EdgeRow`, so it shares no cells with {@link recordedCommonCells} — but it
 * projects through the same column list, which is what keeps its VALUES tuple
 * and its INSERT column clause in the order the relation actually declares.
 *
 * The fallback after-image read is an un-normalized row, so a nullable column
 * can arrive as SQL `null` rather than `undefined`; `??` covers both.
 */
const recordedIdentityAssertionCells: Record<
  (typeof RECORDED_IDENTITY_ASSERTION_COLUMNS)[number],
  RecordedCellBuilder<IdentityAssertionStorageRow>
> = {
  history_id: () => sql`${generateId()}`,
  graph_id: (row) => sql`${row.graph_id}`,
  id: (row) => sql`${row.id}`,
  rel: (row) => sql`${row.rel}`,
  a_kind: (row) => sql`${row.a_kind}`,
  a_id: (row) => sql`${row.a_id}`,
  b_kind: (row) => sql`${row.b_kind}`,
  b_id: (row) => sql`${row.b_id}`,
  valid_from: (row) => sql`${row.valid_from}`,
  valid_to: (row) => sql`${row.valid_to ?? sql.raw("NULL")}`,
  created_at: (row) => sql`${row.created_at}`,
  updated_at: (row) => sql`${row.updated_at}`,
  deleted_at: (row) => sql`${row.deleted_at ?? sql.raw("NULL")}`,
  ended_by_kind: (row) => sql`${row.ended_by_kind ?? sql.raw("NULL")}`,
  ended_by_id: (row) => sql`${row.ended_by_id ?? sql.raw("NULL")}`,
  recorded_from: (_row, recordedRevision) => sql`${recordedRevision}`,
  recorded_to: () => sql`${RECORDED_MAX_REVISION}`,
  op: (_row, _recordedRevision, operation) => sql`${operation}`,
};

function recordedValuesTuple<Row, Column extends string>(
  columns: readonly Column[],
  cells: Record<Column, RecordedCellBuilder<Row>>,
  row: Row,
  recordedRevision: number,
  operation: RecordedOperation,
): SqlFragment {
  const tuple = columns.map((column) =>
    cells[column](row, recordedRevision, operation),
  );
  return sql`(${sql.join(tuple, sql`, `)})`;
}

async function insertRecordedRows<Row, Column extends string>(
  target: StatementSource,
  table: SqlFragment,
  columnList: SqlFragment,
  columns: readonly Column[],
  cells: Record<Column, RecordedCellBuilder<Row>>,
  inserts: readonly RecordedInsert<Row>[],
  recordedRevision: number,
): Promise<void> {
  if (inserts.length === 0) return;
  const values = inserts.map((insert) =>
    recordedValuesTuple(
      columns,
      cells,
      insert.row,
      recordedRevision,
      insert.operation,
    ),
  );
  await executeStatement(
    target,
    sql`
      INSERT INTO ${table} (${columnList})
      VALUES ${sql.join(values, sql`, `)}
    `,
  );
}

export function recordedNodeChunkSize(
  facts: RecordedChunkFacts | KeyedSource<never>,
): number {
  return recordedChunkSize(chunkFacts(facts), RECORDED_NODE_COLUMNS.length);
}

export function recordedEdgeChunkSize(
  facts: RecordedChunkFacts | KeyedSource<never>,
): number {
  return recordedChunkSize(chunkFacts(facts), RECORDED_EDGE_COLUMNS.length);
}

export function recordedIdentityAssertionChunkSize(
  facts: RecordedChunkFacts | KeyedSource<never>,
): number {
  return recordedChunkSize(
    chunkFacts(facts),
    RECORDED_IDENTITY_ASSERTION_COLUMNS.length,
  );
}

export function recordedIdentityTransitionChunkSize(
  facts: RecordedChunkFacts | KeyedSource<never>,
): number {
  return recordedChunkSize(
    chunkFacts(facts),
    IDENTITY_TRANSITION_COLUMN_NAMES.length,
  );
}

export function insertRecordedNodeRows(
  target: StatementSource,
  table: SqlFragment,
  inserts: readonly RecordedInsert<NodeRow>[],
  recordedRevision: number,
): Promise<void> {
  return insertRecordedRows(
    target,
    table,
    RECORDED_NODE_COLUMN_LIST,
    RECORDED_NODE_COLUMNS,
    recordedNodeCells,
    inserts,
    recordedRevision,
  );
}

export function insertRecordedEdgeRows(
  target: StatementSource,
  table: SqlFragment,
  inserts: readonly RecordedInsert<EdgeRow>[],
  recordedRevision: number,
): Promise<void> {
  return insertRecordedRows(
    target,
    table,
    RECORDED_EDGE_COLUMN_LIST,
    RECORDED_EDGE_COLUMNS,
    recordedEdgeCells,
    inserts,
    recordedRevision,
  );
}

export function insertRecordedIdentityAssertionRows(
  target: StatementSource,
  table: SqlFragment,
  inserts: readonly RecordedInsert<IdentityAssertionStorageRow>[],
  recordedRevision: number,
): Promise<void> {
  return insertRecordedRows(
    target,
    table,
    RECORDED_IDENTITY_ASSERTION_COLUMN_LIST,
    RECORDED_IDENTITY_ASSERTION_COLUMNS,
    recordedIdentityAssertionCells,
    inserts,
    recordedRevision,
  );
}
