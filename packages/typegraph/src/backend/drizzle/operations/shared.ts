import {
  type AnyColumn,
  getTableColumns,
  getTableName,
  type Placeholder,
  type SQL,
  sql,
  type SQLWrapper,
  type Table,
} from "drizzle-orm";

import { getDialect } from "../../../query/dialect";
import type { SqlFragment } from "../../../query/sql-fragment";
import { fitsOneStatement, jsonRow, jsonRows } from "../../../utils/json-rows";
import { postgresTextArray } from "../../../utils/postgres-text-array";
import type { PrimaryKeyRelation } from "../../../utils/sql-errors";
import type { NodeRowLock, SqlDialect } from "../../types";
import { toDrizzleSql } from "../execution/types";
import type { PostgresTables } from "../schema/postgres";
import type { SqliteTables } from "../schema/sqlite";

export type Tables = SqliteTables | PostgresTables;

/**
 * Every relation name the backend's configured schema owns: each Drizzle
 * table's physical name plus the fulltext relation, which Drizzle cannot
 * model. Per-field vector tables are not listed: their names always end in a
 * hash suffix (`vectorPhysicalName`), so no fixed statement name can equal one.
 */
export function configuredRelationNames(tables: Tables): readonly string[] {
  const relations: readonly (Table | string)[] = Object.values<Table | string>(
    tables,
  );
  return relations.map((relation) =>
    typeof relation === "string" ? relation : getTableName(relation),
  );
}

/**
 * A row-lock clause for the trailing locking position of a `SELECT`. `of`
 * names the `FROM` aliases it locks; without it the clause locks every row
 * the `SELECT` reads. A dialect whose engine already serializes writers
 * renders an empty clause.
 */
export type RowLockClause = (of?: readonly string[]) => SQL;

/**
 * The ids an id-set statement names: each bound as a parameter of its own, or
 * all of them in the text of one PostgreSQL array (`postgresTextArray`).
 */
export type BoundIds<Value = string | Placeholder> =
  Readonly<{ separate: readonly Value[] }> | Readonly<{ textArray: Value }>;

const BINDS_TEXT_ARRAYS = {
  sqlite: false,
  postgres: true,
} as const satisfies Record<SqlDialect, boolean>;

/**
 * How `dialect` binds `ids`. PostgreSQL takes one array, so that a statement
 * has one text for any number of ids; it plans the same index scan for either
 * form. One id is bound apart: PostgreSQL plans `IN` of one value as an
 * equality, which finds the id index even on a table without statistics, where
 * an array of one reads the whole kind. An untyped caller's nested statement
 * is not text and cannot go into an array.
 */
export function bindIds(
  ids: readonly string[],
  dialect: SqlDialect,
): BoundIds<string> {
  return (
      BINDS_TEXT_ARRAYS[dialect] &&
        ids.length > 1 &&
        ids.every((id) => typeof id === "string")
    ) ?
      { textArray: postgresTextArray(ids) }
    : { separate: ids };
}

/** Whether `column` is one of `ids`. */
export function isOneOfIds(column: AnyColumn, ids: BoundIds): SQL {
  return "textArray" in ids ?
      sql`${column} = ANY(${ids.textArray}::text[])`
    : sql`${column} IN (${sql.join(
        ids.separate.map((id) => sql`${id}`),
        sql`, `,
      )})`;
}

/**
 * `condition`, checked on each row an index finds rather than used to choose
 * the index or to estimate how many rows there are. For a lookup by id that
 * must find its row through the id index on a table without statistics, where
 * PostgreSQL expects `deleted_at IS NULL` to hold for almost no row and picks
 * a partial index of live rows that does not lead to the id.
 */
export function checkedOnRow(condition: SQL): SQL {
  return sql`CASE WHEN ${condition} THEN TRUE ELSE FALSE END`;
}

/**
 * {@link isOneOfIds} for a statement that is prepared once and run with many
 * lists. PostgreSQL joins to the list as a relation. A cached plan compares an
 * array element by element with every row an index returns, which on a table
 * without statistics is every row of the kind.
 */
export function isListedId(column: AnyColumn, ids: BoundIds): SQL {
  return "textArray" in ids ?
      sql`${column} IN (SELECT unnest(${ids.textArray}::text[]))`
    : isOneOfIds(column, ids);
}

/** One {@link RowLockClause} per node-row lock purpose (see `NodeRowLock`). */
export type NodeRowLockClauses = Readonly<Record<NodeRowLock, RowLockClause>>;

/**
 * The names a relation's PRIMARY KEY constraint can carry, given the relation
 * name and its key columns.
 *
 * Two, because TypeGraph supports two provisioning paths for the same schema
 * and they name the constraint differently:
 *
 *  - TypeGraph's own DDL (`generatePostgresCreateTableSQL`) emits an UNNAMED
 *    `PRIMARY KEY (...)` clause, which PostgreSQL names `<relation>_pkey`;
 *  - `drizzle-kit` renders the Drizzle `primaryKey({ columns })` builder with
 *    its explicit name, `<relation>_<column>_..._pk`.
 *
 * Both are derived rather than hardcoded so a custom table name is covered
 * too. Accepting only these two — never
 * an arbitrary unique constraint on the relation — is what keeps a declared
 * `unique: true` index violation out of the duplicate-identity classification.
 *
 * One declared bound: PostgreSQL clips every identifier to 63 bytes, and clips
 * the RELATION part to make room for the `_pkey` it appends, so a custom
 * relation name long enough to overflow that (58+ bytes) is named something
 * neither of these matches. Classification then simply does not happen and the
 * driver failure surfaces as it did before — no misattribution, just no
 * translation.
 */
function primaryKeyConstraintNames(
  relation: string,
  keyColumns: readonly string[],
): readonly string[] {
  return [`${relation}_pkey`, `${relation}_${keyColumns.join("_")}_pk`];
}

/**
 * The nodes relation's identity constraint: `(graph_id, kind, id)`, the tuple
 * every node read also filters on.
 */
export function nodePrimaryKeyConstraint(
  nodes: Tables["nodes"],
): PrimaryKeyRelation {
  const relation = getTableName(nodes);
  const sqliteColumns = [nodes.graphId.name, nodes.kind.name, nodes.id.name];
  return {
    table: relation,
    constraintNames: primaryKeyConstraintNames(relation, sqliteColumns),
    sqliteColumns,
  };
}

/**
 * The edges relation's identity constraint: `(graph_id, id)`. An edge id is
 * unique per graph without its kind, so the key is one column shorter than a
 * node's.
 */
export function edgePrimaryKeyConstraint(
  edges: Tables["edges"],
): PrimaryKeyRelation {
  const relation = getTableName(edges);
  const sqliteColumns = [edges.graphId.name, edges.id.name];
  return {
    table: relation,
    constraintNames: primaryKeyConstraintNames(relation, sqliteColumns),
    sqliteColumns,
  };
}

/**
 * Converts undefined to SQL NULL for use in template literals.
 * Drizzle doesn't handle undefined in sql`` templates correctly.
 */
export function sqlNull<Value extends string | Placeholder>(
  value: Value | undefined,
): SQL | Value {
  return value ?? sql.raw("NULL");
}

/**
 * Gives a bound value the destination column's declared SQL type before it
 * enters a CTE. PostgreSQL otherwise resolves JSON and timestamp parameters in
 * a standalone `VALUES` relation as text, then refuses to assign them to their
 * typed destination columns. SQLite's declared types make the same lowering a
 * no-op in practice, so write programs keep one shared statement shape.
 */
export function castBoundValueForColumn(
  column: Readonly<{ getSQLType: () => string }>,
  value: unknown,
): SQL {
  return sql`CAST(${value} AS ${sql.raw(column.getSQLType())})`;
}

/**
 * The `AND valid_from …` conjunction a write carries when its caller ASSERTED
 * the lower bound the target row already holds (see
 * {@link UpdateNodeParams.expectedValidFrom} /
 * {@link UpdateEdgeParams.expectedValidFrom}).
 *
 * NULL-SAFE by construction, and that is the whole point of routing both
 * entities through one builder: `valid_from` is nullable (an open-left window),
 * and `col = NULL` is UNKNOWN in SQL, so the obvious `AND col = ?` spelling
 * turns "I checked that this row has no lower bound" into a predicate that
 * matches NOTHING — an assertion that always fails is as wrong as one that
 * never runs. The three states are therefore distinct:
 *
 *  - `undefined` — the caller asserted nothing; no predicate is emitted.
 *  - `null` — the caller read an OPEN-LEFT window; emits `IS NULL`.
 *  - a string — the caller read that bound; emits `= <bound>`.
 *
 * One owner: nodes and edges share this function so the two statements cannot
 * drift into disagreeing about what "the bound I read" means.
 */
export function expectedValidFromPredicate(
  column: SQLWrapper,
  expected: string | SQLWrapper | null | undefined,
): SQL {
  if (expected === undefined) return sql.empty();
  if (expected === null) return sql` AND ${column} IS NULL`;
  return sql` AND ${column} = ${expected}`;
}

/**
 * The edges with one endpoint at a node, as `(graph AND from side) OR (graph
 * AND to side)`. `graphId`, `kind` and `id` are bound values or columns of an
 * outer row.
 *
 * The graph equality is repeated inside each arm, with no conjunct shared by
 * both, on purpose. A shared `graph_id = ?` conjunct gives SQLite a
 * single-index plan to weigh against the two endpoint seeks: with no
 * `sqlite_stat1` it takes that plan and walks every edge in the graph. With
 * the graph inside each arm, every plan SQLite can choose is the two endpoint
 * index seeks. PostgreSQL plans both spellings as the same BitmapOr. An edge
 * that is a self-loop matches both arms and is still one row.
 *
 * This holds because each occurrence is its own bound parameter, as every
 * bundled driver executes it. SQLite lifts a term common to every arm of an OR
 * out of it, so the same statement with the graph id inlined as a literal
 * would plan the graph-wide range again.
 *
 * History capture's `queryConnectedEdges`
 * (`store/recorded-capture/flush.ts`) selects the same edges as a portable
 * fragment and spells the predicate the same way; keep the two in step.
 *
 * `idAmong` also states the bound ids an outer row's `id` is one of. The
 * column alone tells a planner only how many edges an average node has, which
 * on a graph whose edges meet at a few hubs is most of them.
 */
export function edgeAtEitherEndpoint(
  edges: Tables["edges"],
  endpoint: Readonly<{
    graphId: SQLWrapper | string;
    kind: SQLWrapper | string;
    id: SQLWrapper | string;
    idAmong?: readonly string[];
  }>,
): SQL {
  const idAmong = (column: AnyColumn): SQL =>
    endpoint.idAmong === undefined ?
      sql.empty()
    : sql` AND ${column} IN (${sql.join(
        endpoint.idAmong.map((id) => sql`${id}`),
        sql`, `,
      )})`;
  return sql`
    (
            (${edges.graphId} = ${endpoint.graphId} AND ${edges.fromKind} = ${endpoint.kind} AND ${edges.fromId} = ${endpoint.id}${idAmong(edges.fromId)})
            OR (${edges.graphId} = ${endpoint.graphId} AND ${edges.toKind} = ${endpoint.kind} AND ${edges.toId} = ${endpoint.id}${idAmong(edges.toId)})
          )
  `;
}

export function quotedColumn(column: { name: string }): SQL {
  return sql.raw(`"${column.name.replaceAll('"', '""')}"`);
}

/**
 * The predicate a CURRENT read applies to one temporal relation: not
 * tombstoned, and `now` inside the row's validity window — the same window
 * `compileTemporalFilter({ mode: "current" })` compiles for an ordinary read
 * (`src/query/compiler/temporal.ts`), NOT `valid_to IS NULL`: a
 * currently-valid row may carry a bounded FUTURE `valid_to`.
 *
 * The one owner of "what counts as a currently-valid row" for hand-rendered
 * statements, so a change to the window's boundaries cannot reach some of them
 * and miss others. `now` stays a bound parameter, so every statement a caller
 * renders from one sample reads against the same instant.
 */
function currentWindowPredicate(
  relation: string,
  columns: Pick<Tables["nodes"], "deletedAt" | "validFrom" | "validTo">,
  now: string,
): SQL {
  const deletedAt = qualifiedColumn(relation, columns.deletedAt);
  const validFrom = qualifiedColumn(relation, columns.validFrom);
  const validTo = qualifiedColumn(relation, columns.validTo);
  return sql`${deletedAt} IS NULL AND (${validFrom} IS NULL OR ${validFrom} <= ${now}) AND (${validTo} IS NULL OR ${validTo} > ${now})`;
}

/** Qualifies a column with a relation name, the rendering both dialects read. */
export function qualifiedColumn(
  relation: string,
  column: Readonly<{ name: string }>,
): SQL {
  return sql`${quotedTableName(relation)}.${quotedColumn(column)}`;
}

/**
 * Returns a quoted SQL identifier for a bare table name string.
 * Use when the operation targets a table that isn't represented as a
 * Drizzle table object (e.g. the FTS5 virtual table).
 */
export function quotedTableName(tableName: string): SQL {
  return sql.raw(`"${tableName.replaceAll('"', '""')}"`);
}

const EXISTING_COLUMN_QUALIFIERS = {
  postgres: (tableName: string, columnName: string) =>
    sql`${quotedTableName(tableName)}.${quotedColumn({ name: columnName })}`,
  sqlite: (_tableName: string, columnName: string) =>
    quotedColumn({ name: columnName }),
} satisfies Record<SqlDialect, (tableName: string, columnName: string) => SQL>;

/**
 * The EXISTING row's column inside an `ON CONFLICT ... DO UPDATE`, as
 * opposed to `excluded.<column>` (the row that was proposed for insertion).
 * PostgreSQL requires this reference qualified with the table name to
 * disambiguate it from `excluded`; SQLite takes the bare column. Every
 * upsert builder that reads the conflicting row routes through this one
 * owner instead of re-spelling the qualification: `buildInsertUnique`,
 * `buildInsertUniqueBatch`, and `buildInsertUniqueFromSource` (all in
 * `operations/uniques.ts`), plus the atomic node claim upsert in
 * `operations/atomic-node-claims.ts` — four call sites.
 */
export function existingColumn(
  dialect: SqlDialect,
  tableName: string,
  columnName: string,
): SQL {
  return EXISTING_COLUMN_QUALIFIERS[dialect](tableName, columnName);
}

/**
 * `column` (an identifier or raw fragment, e.g. `sql.identifier("node_id")`
 * or `sql.raw("node_id")`) rendered so that ORDER BY sorts it by code point
 * on both engines.
 *
 * Relevance-ranking SQL breaks score ties on `node_id`. Left bare, Postgres
 * sorts it under the column's collation — a linguistic collation such as
 * `en_US.UTF-8` orders `a, A, b, B` where byte order gives `A, B, a, b`, so
 * the same query returns different pages on two databases whose `datcollate`
 * differs. SQLite's default `BINARY` collation is already code-point order,
 * as is the store's `compareCodePoints`, which ranks the same rows whenever a
 * search falls back to fusing in JavaScript.
 *
 * `DialectAdapter.binaryText` is the repo's one owner of this decision
 * (`COLLATE "C"` on Postgres, identity on SQLite — the same seam
 * `src/store/algorithms/**` and `identity/interchange-read.ts` already
 * consume), so this reaches it instead of re-spelling the collation choice.
 * Forcing the `C` collation on Postgres makes all three agree. The ranking is
 * sorted anyway (no index supplies the order), so this costs nothing.
 */
export function codePointOrderKey(
  column: SqlFragment,
  dialect: SqlDialect,
): SQL {
  return toDrizzleSql(getDialect(dialect).binaryText(column), dialect);
}

/**
 * Subquery yielding the ids of CURRENT nodes of one kind — the candidate
 * set a facade search statement is allowed to return. Passed into the
 * fulltext and vector search builders so top-k is computed over current
 * rows in SQL, instead of ranking side-table rows first and dropping
 * tombstoned/expired nodes after (which silently shrinks results below
 * `limit` under index drift).
 *
 * Currency is {@link currentWindowPredicate}: non-tombstoned AND inside the
 * validity window. The instant is BOUND as a parameter (the backend's
 * clock, same source as its write timestamps) rather than compiled as a
 * per-row SQL now() call — on SQLite a per-row strftime() across two
 * search legs dominated unfiltered facade searches.
 */
export function liveNodeIdsSubquery(
  nodes: Tables["nodes"],
  graphId: string,
  nodeKind: string,
  nowIso: string,
): SQL {
  return sql`SELECT ${nodes.id} AS node_id FROM ${nodes} WHERE ${nodes.graphId} = ${graphId} AND ${nodes.kind} = ${nodeKind} AND ${currentWindowPredicate(getTableName(nodes), nodes, nowIso)}`;
}

export function nodeColumnList(nodes: Tables["nodes"]): SQL {
  return sql.raw(
    `"${nodes.graphId.name}", "${nodes.kind.name}", "${nodes.id.name}", "${nodes.props.name}", "${nodes.version.name}", "${nodes.validFrom.name}", "${nodes.validTo.name}", "${nodes.createdAt.name}", "${nodes.updatedAt.name}"`,
  );
}

export function edgeColumnList(edges: Tables["edges"]): SQL {
  return sql.raw(
    `"${edges.graphId.name}", "${edges.id.name}", "${edges.kind.name}", "${edges.fromKind.name}", "${edges.fromId.name}", "${edges.toKind.name}", "${edges.toId.name}", "${edges.props.name}", "${edges.matchIdentityName.name}", "${edges.matchIdentityKey.name}", "${edges.validFrom.name}", "${edges.validTo.name}", "${edges.createdAt.name}", "${edges.updatedAt.name}"`,
  );
}

/** The rows a set update writes, as one relation of its statement. */
export type SetUpdateInput = Readonly<{
  /** Defines the relation, for the statement's `WITH`. */
  definition: SQL;
  relation: SQL;
  column: (name: string) => SQL;
  /** Whether a row of the updated table is the one a row of the input names. */
  matchesRow: SQL;
}>;

/**
 * Binds the rows a set update writes, each value once however many clauses
 * read it. A statement joins its table to this relation: looking each row up in
 * a subquery would read the whole relation once per row.
 *
 * The graph and the kind are columns of the relation and it is materialized, so
 * that the planner cannot turn them back into constants on the table. Given a
 * constant graph, PostgreSQL takes it for a few rows while the table has no
 * fresh statistics, and scans all of the graph again for every row it writes
 * (see `buildUpdateNodeSet`).
 */
export function setUpdateInput(
  table: Tables["nodes"] | Tables["edges"],
  name: string,
  target: Readonly<{ graphId: string; kind: string }>,
  columns: readonly ["id", ...string[]],
  rows: readonly (readonly SQL[])[],
): SetUpdateInput {
  const relation = sql`${sql.identifier(name)}`;
  const column = (columnName: string): SQL =>
    sql`${relation}.${sql.identifier(columnName)}`;
  // `column1`, `column2`, … is what both engines call the columns of `VALUES`.
  const given = columns.map((_, index) => sql.identifier(`column${index + 1}`));
  const definition = sql`
    ${relation} (${sql.join(
      ["graph_id", "kind", ...columns].map((each) => sql.identifier(each)),
      sql`, `,
    )}) AS MATERIALIZED (
          SELECT ${castBoundValueForColumn(table.graphId, target.graphId)}, ${castBoundValueForColumn(table.kind, target.kind)}, ${sql.join(given, sql`, `)}
          FROM (VALUES ${sql.join(
            rows.map((row) => sql`(${sql.join([...row], sql`, `)})`),
            sql`, `,
          )}) AS ${sql.identifier("given")}
        )
  `;
  const matchesRow = sql`
    ${table.graphId} = ${column("graph_id")}
          AND ${table.kind} = ${column("kind")}
          AND ${table.id} = ${column("id")}
  `;
  return { definition, relation, column, matchesRow };
}

/**
 * Every column of `table`, for a `RETURNING` beside a joined relation, where
 * `*` would return that relation's columns too.
 */
export function everyColumn(table: Tables["nodes"] | Tables["edges"]): SQL {
  return sql.join(
    Object.values(getTableColumns(table)).map((column) => sql`${column}`),
    sql`, `,
  );
}

/** The rows of a set write: what each column of each row is given. */
export type GivenRows = Readonly<{
  /** The table whose column types the values take. */
  table: Tables["nodes"] | Tables["edges"] | Tables["uniques"];
  columns: readonly Readonly<{ name: string; getSQLType: () => string }>[];
  /**
   * Each row's values in the order of `columns`; JSON columns as JSON text.
   * Called only by the form that binds them, so that no document is
   * serialized for a form the dialect does not take.
   */
  rows: () => readonly (readonly (string | number | undefined)[])[];
}>;

const JSON_COLUMN_TYPES: ReadonlySet<string> = new Set(["json", "jsonb"]);

const READS_ROWS_FROM_JSON = {
  sqlite: false,
  postgres: true,
} as const satisfies Record<SqlDialect, boolean>;

/**
 * The query that reads `given` from one JSON parameter, or `undefined` where
 * the rows have to be bound value by value: on SQLite, whose statements are
 * compiled in the same process, and for more text than one parameter should
 * carry.
 *
 * A `VALUES` list spells and binds every value of every row, so each call
 * renders, sends, parses and plans a statement of its own as long as the set.
 * This one has the same text for any number of rows.
 *
 * The row type is taken from a query that reads no row, not from a cast, so
 * that a missing table is reported as one and not as an unknown type.
 */
export function givenRowsQuery(
  { table, columns, rows }: GivenRows,
  dialect: SqlDialect,
): SQL | undefined {
  if (!READS_ROWS_FROM_JSON[dialect]) return undefined;
  const members = columns.map((column) => ({
    name: column.name,
    isJson: JSON_COLUMN_TYPES.has(column.getSQLType()),
  }));
  const texts = rows().map((row) =>
    jsonRow(
      members.map(({ name, isJson }, index) => {
        const value = row[index];
        return [
          name,
          isJson && typeof value === "string" ? { json: value } : value,
        ];
      }),
    ),
  );
  if (!fitsOneStatement(texts)) return undefined;
  const names = sql.join(
    columns.map(({ name }) => sql.identifier(name)),
    sql`, `,
  );
  return sql`SELECT ${names} FROM json_populate_recordset((SELECT stored FROM ${table} AS stored WHERE FALSE), ${jsonRows(texts)}::json)`;
}

/**
 * The query that reads `given`: from one JSON parameter where
 * {@link givenRowsQuery} can, else from a `VALUES` list that binds each value
 * with its column's type.
 */
export function rowsOf(given: GivenRows, dialect: SqlDialect): SQL {
  return (
    givenRowsQuery(given, dialect) ??
    sql`VALUES ${sql.join(
      given.rows().map(
        (row) =>
          sql`(${sql.join(
            given.columns.map((column, index) =>
              castBoundValueForColumn(column, row[index] ?? sql.raw("NULL")),
            ),
            sql`, `,
          )})`,
      ),
      sql`, `,
    )}`
  );
}
