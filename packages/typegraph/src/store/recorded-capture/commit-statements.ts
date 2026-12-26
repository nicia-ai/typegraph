/**
 * The statements of a recorded commit, each built once per schema and shape.
 *
 * A shape is everything that changes a statement's text: the dialect, the
 * fused steps, and how many rows of each relation it carries. Values never
 * change the text (a missing timestamp binds NULL), so the statements a store
 * runs on every commit are the same few texts, which is also what lets a
 * driver keep them prepared.
 */
import { type EdgeRow, type NodeRow } from "../../backend/types";
import {
  RECORDED_FIRST_REVISION,
  RECORDED_MAX_REVISION,
} from "../../core/temporal";
import { type IdentityAssertionStorageRow } from "../../identity/storage-types";
import {
  recordedAnchorsTable,
  type SqlSchema,
} from "../../query/compiler/schema";
import { getDialect } from "../../query/dialect";
import { type SqlDialect } from "../../query/dialect/types";
import {
  createSqlTemplate,
  sql,
  type SqlFragment,
  type SqlTemplate,
  type SqlTemplateSlot,
} from "../../query/sql-fragment";
import { getOrCreateLru } from "../../utils/lru";
import { chooseRelationNames } from "../../utils/relation-names";
import {
  OPEN_REVISION_SQL,
  RECORDED_EDGES,
  RECORDED_IDENTITY_ASSERTIONS,
  RECORDED_NODES,
  type RecordedImage,
  type RecordedInsert,
  type RecordedOperation,
  type RecordedRelation,
} from "./relations";

/**
 * Floor sentinel used only to seed-and-lock a graph's clock row before the
 * read/advance/write sequence on SQLite-family backends. Always overwritten by
 * the real commit within the same transaction. Revision zero is reserved for
 * this internal row and is never exposed as a valid recorded instant.
 */
export const RECORDED_MIN_REVISION = 0;
export const RECORDED_MIN_TIME = "1970-01-01T00:00:00.000Z";

type BoundScalar = string | number | null;

// ---------------------------------------------------------------------------
// Statement cache
// ---------------------------------------------------------------------------

/** Distinct shapes kept per schema. A store's steady state uses a handful. */
const STATEMENT_CACHE_MAX = 64;

/** Statements over more rows are built for the one call that needs them. */
const CACHED_STATEMENT_ROWS_MAX = 16;

/**
 * A store holds one frozen schema for its lifetime, so the schema owns the
 * statements spelled over its tables and they are collected together.
 */
const STATEMENTS = new WeakMap<SqlSchema, Map<string, SqlTemplate<never>>>();

function cachedStatement<Input>(
  schema: SqlSchema,
  key: string,
  rowCount: number,
  build: () => SqlTemplate<Input>,
): SqlTemplate<Input> {
  if (rowCount > CACHED_STATEMENT_ROWS_MAX) return build();
  let statements = STATEMENTS.get(schema);
  if (statements === undefined) {
    statements = new Map();
    STATEMENTS.set(schema, statements);
  }
  // A key names the builder and its whole shape, so it fixes the input type.
  return getOrCreateLru(
    statements as Map<string, SqlTemplate<Input>>,
    key,
    STATEMENT_CACHE_MAX,
    build,
  );
}

// Every template below is built by a function of its shape alone. A slot's
// reader lives as long as the cached template, so a builder that closed over a
// call's arguments would keep that commit's rows alive with it.

const COMMA = sql`, `;

function columnList(columns: readonly string[]): SqlFragment {
  return sql.raw(columns.join(", "));
}

function positions(count: number): readonly number[] {
  return Array.from({ length: count }, (_, index) => index);
}

// ---------------------------------------------------------------------------
// Clock advance
// ---------------------------------------------------------------------------

export type ClockAdvance = Readonly<{ graphId: string; wallTime: string }>;

/**
 * Advances a graph's clock by one revision from the row it finds, and returns
 * the revision with the graph's origin.
 *
 * The new values are computed from the stored row the upsert conflicts with,
 * which the engine locks and rereads, so two writers never take one revision
 * whatever either saw before. It returns no row, and has written nothing, in
 * every state it does not decide: the graph has no usable origin yet, the
 * stored revision or wall time is not one it can advance from, or the stored
 * wall time is ahead of this one. The portable allocation then runs in full
 * and initializes, clamps or refuses as it always has.
 *
 * `after` is a relation the row is proposed from, for a lock that must be held
 * before the row is touched.
 */
function clockAdvanceSql<Input>(
  schema: SqlSchema,
  dialect: SqlDialect,
  slot: SqlTemplateSlot<Input>,
  read: (input: Input) => ClockAdvance,
  after?: SqlFragment,
): SqlFragment {
  const clock = schema.recordedClockTable;
  const graphId = () => slot((input) => read(input).graphId);
  const source = after === undefined ? sql`` : sql`${after} CROSS JOIN `;
  return sql`
    INSERT INTO ${clock} (graph_id, revision, recorded_at)
    SELECT owner.graph_id, ${sql.raw(String(RECORDED_FIRST_REVISION))}, ${slot((input) => read(input).wallTime)}
    FROM ${source}${schema.revisionOriginsTable} owner
    WHERE owner.graph_id = ${graphId()} AND owner.origin <> ''
    ON CONFLICT (graph_id) DO UPDATE
    SET revision = ${clock}.revision + 1, recorded_at = excluded.recorded_at
    WHERE ${clock}.revision >= ${sql.raw(String(RECORDED_MIN_REVISION))}
      AND ${clock}.revision < ${sql.raw(String(RECORDED_MAX_REVISION - 1))}
      AND ${clock}.recorded_at >= ${sql.raw(`'${RECORDED_MIN_TIME}'`)}
      AND ${clock}.recorded_at <= excluded.recorded_at
      AND ${getDialect(dialect).isOrderedWallTime(sql`${clock}.recorded_at`)}
    RETURNING revision, (
      SELECT origin FROM ${schema.revisionOriginsTable} WHERE graph_id = ${graphId()}
    ) AS origin
  `;
}

function buildClockAdvance(
  schema: SqlSchema,
  dialect: SqlDialect,
): SqlTemplate<ClockAdvance> {
  return createSqlTemplate((slot) =>
    clockAdvanceSql(schema, dialect, slot, (input) => input),
  );
}

/** {@link clockAdvanceSql} as a statement of its own. */
export function clockAdvanceStatement(
  schema: SqlSchema,
  dialect: SqlDialect,
  advance: ClockAdvance,
): SqlFragment {
  return cachedStatement(schema, `clock:${dialect}`, 0, () =>
    buildClockAdvance(schema, dialect),
  ).bind(advance);
}

export type RetainedAnchor = Readonly<{
  graphId: string;
  origin: string;
  revision: number;
  recordedAt: string;
}>;

function buildRetainAnchor(schema: SqlSchema): SqlTemplate<RetainedAnchor> {
  return createSqlTemplate(
    (slot) => sql`
      INSERT INTO ${recordedAnchorsTable(schema)} (graph_id, origin, revision, recorded_at)
      VALUES (${slot((input) => input.graphId)}, ${slot((input) => input.origin)}, ${slot((input) => input.revision)}, ${slot((input) => input.recordedAt)})
    `,
  );
}

export function retainAnchorStatement(
  schema: SqlSchema,
  anchor: RetainedAnchor,
): SqlFragment {
  return cachedStatement(schema, "anchor", 0, () =>
    buildRetainAnchor(schema),
  ).bind(anchor);
}

// ---------------------------------------------------------------------------
// One step per statement
// ---------------------------------------------------------------------------

export type IntervalClose = Readonly<{
  graphId: string;
  /** Names the kind for a relation whose ids are unique within one. */
  kind: string | undefined;
  ids: readonly string[];
  revision: number;
}>;

type ClosableRelation = Pick<RecordedRelation<never>, "name" | "table">;

function buildCloseIntervals(
  schema: SqlSchema,
  relation: ClosableRelation,
  byKind: boolean,
  count: number,
): SqlTemplate<IntervalClose> {
  return createSqlTemplate((slot) => {
    const kindFilter =
      byKind ? sql`AND kind = ${slot((input) => input.kind)}` : sql``;
    const ids = positions(count).map((index) =>
      slot((input) => input.ids[index]),
    );
    return sql`
      UPDATE ${relation.table(schema)}
      SET recorded_to = ${slot((input) => input.revision)}
      WHERE graph_id = ${slot((input) => input.graphId)}
        ${kindFilter}
        AND recorded_to = ${OPEN_REVISION_SQL}
        AND id IN (${sql.join(ids, COMMA)})
      RETURNING id, deleted_at
    `;
  });
}

/** Closes the open intervals of `ids`, returning what each one had recorded. */
export function closeIntervalsStatement(
  schema: SqlSchema,
  relation: ClosableRelation,
  close: IntervalClose,
): SqlFragment {
  const count = close.ids.length;
  const byKind = close.kind !== undefined;
  return cachedStatement(
    schema,
    `close:${relation.name}:${byKind}:${count}`,
    count,
    () => buildCloseIntervals(schema, relation, byKind, count),
  ).bind(close);
}

type OpenedRow = Readonly<{
  values: readonly BoundScalar[];
  operation: RecordedOperation;
}>;

type IntervalOpen = Readonly<{
  rows: readonly OpenedRow[];
  revision: number;
}>;

/** The bound columns of one after-image, in the relation's column order. */
function imageValues<Row>(
  relation: RecordedRelation<Row>,
  image: RecordedImage<Row>,
): readonly BoundScalar[] {
  const values: BoundScalar[] = [];
  for (const [, cell] of relation.columns) {
    if (cell.source === "image") values.push(cell.read(image));
  }
  return values;
}

/** The columns {@link imageValues} binds, in its order. */
function imageColumns<Row>(relation: RecordedRelation<Row>): readonly string[] {
  return relation.columns.flatMap(([column, cell]) =>
    cell.source === "image" ? [column] : [],
  );
}

function buildOpenIntervals(
  schema: SqlSchema,
  relation: RecordedRelation<never>,
  count: number,
): SqlTemplate<IntervalOpen> {
  return createSqlTemplate((slot) => {
    const tuples = positions(count).map((index) => {
      let imagePosition = 0;
      const cells = relation.columns.map(([, cell]) => {
        switch (cell.source) {
          case "image": {
            const position = imagePosition;
            imagePosition += 1;
            return slot((input) => input.rows[index]?.values[position]);
          }
          case "revision": {
            return slot((input) => input.revision);
          }
          case "operation": {
            return slot((input) => input.rows[index]?.operation);
          }
          case "constant": {
            return cell.value;
          }
        }
      });
      return sql`(${sql.join(cells, COMMA)})`;
    });
    return sql`
      INSERT INTO ${relation.table(schema)} (${columnList(relation.columns.map(([column]) => column))})
      VALUES ${sql.join(tuples, COMMA)}
    `;
  });
}

/** Opens one interval per row at the commit's revision. */
export function openIntervalsStatement<Row>(
  schema: SqlSchema,
  relation: RecordedRelation<Row>,
  opened: readonly RecordedInsert<Row>[],
  revision: number,
): SqlFragment {
  const count = opened.length;
  return cachedStatement(schema, `open:${relation.name}:${count}`, count, () =>
    buildOpenIntervals(schema, relation, count),
  ).bind({
    rows: opened.map((insert) => ({
      values: imageValues(relation, insert),
      operation: insert.operation,
    })),
    revision,
  });
}

// ---------------------------------------------------------------------------
// The whole commit in one statement
// ---------------------------------------------------------------------------

/**
 * One touched entity: its after-image, or its key alone when the transaction
 * left no row (a hard delete), which closes an interval and opens none.
 */
export type CommitEntry<Row> =
  | Readonly<{ image: RecordedImage<Row> }>
  | Readonly<{
      image: undefined;
      key: Readonly<{ kind?: string; id: string }>;
    }>;

export type RecordedCommitEntries = Readonly<{
  nodes: readonly CommitEntry<NodeRow>[];
  edges: readonly CommitEntry<EdgeRow>[];
  identity: readonly CommitEntry<IdentityAssertionStorageRow>[];
}>;

export const NO_COMMIT_ENTRIES: RecordedCommitEntries = Object.freeze({
  nodes: [],
  edges: [],
  identity: [],
});

function entryValues<Row>(
  relation: RecordedRelation<Row>,
  graphId: string,
  entry: CommitEntry<Row>,
): readonly BoundScalar[] {
  if (entry.image !== undefined) return imageValues(relation, entry.image);
  const key: Readonly<Record<string, string | undefined>> = {
    graph_id: graphId,
    ...entry.key,
  };
  // eslint-disable-next-line unicorn/no-null -- a NULL history id marks a row that only closes.
  return imageColumns(relation).map((column) => key[column] ?? null);
}

/** A relation with this commit's rows laid out as the statement binds them. */
type CommitPart = Readonly<{
  relation: RecordedRelation<never>;
  rows: readonly (readonly BoundScalar[])[];
}>;

function commitPart<Row>(
  relation: RecordedRelation<Row>,
  graphId: string,
  entries: readonly CommitEntry<Row>[],
): CommitPart {
  return {
    relation,
    rows: entries.map((entry) => entryValues(relation, graphId, entry)),
  };
}

/** The relations {@link recordedCommitStatement} introduces, by their plain names. */
const COMMIT_RELATIONS = [
  "recorded_lock",
  "recorded_commit",
  "recorded_anchor",
  "nodes_image",
  "nodes_closed",
  "nodes_opened",
  "edges_image",
  "edges_closed",
  "edges_opened",
  "identity_image",
  "identity_closed",
  "identity_opened",
] as const;

type CommitRelationNames = Readonly<
  Record<(typeof COMMIT_RELATIONS)[number], string>
>;

/** {@link COMMIT_RELATIONS}, none of them the name of a configured table. */
function commitRelationNames(schema: SqlSchema): CommitRelationNames {
  return chooseRelationNames(Object.values(schema.tables), COMMIT_RELATIONS);
}

type CommitInput = ClockAdvance & Readonly<{ parts: readonly CommitPart[] }>;

/** What fixes the text of a {@link CommitPart}'s steps. */
type CommitPartShape = Readonly<{
  relation: RecordedRelation<never>;
  rowCount: number;
}>;

/** The steps of one relation: its images, the intervals closed, those opened. */
function relationSteps(
  schema: SqlSchema,
  slot: SqlTemplateSlot<CommitInput>,
  names: CommitRelationNames,
  { relation, rowCount }: CommitPartShape,
  partIndex: number,
): readonly SqlFragment[] {
  const table = relation.table(schema);
  const columns = imageColumns(relation);
  const image = sql.raw(names[`${relation.name}_image`]);
  const closed = sql.raw(names[`${relation.name}_closed`]);
  const opened = sql.raw(names[`${relation.name}_opened`]);
  const commit = sql.raw(names.recorded_commit);
  const keyMatches = (left: SqlFragment, right: SqlFragment): SqlFragment =>
    sql.join(
      relation.keyColumns.map(
        (column) =>
          sql`${left}.${sql.raw(column)} = ${right}.${sql.raw(column)}`,
      ),
      sql` AND `,
    );
  // The empty first arm gives every bound column the relation's own type, so
  // no column type is restated here.
  const images = positions(rowCount).map(
    (rowIndex) =>
      sql`SELECT ${sql.join(
        columns.map((_column, valueIndex) =>
          slot((input) => input.parts[partIndex]?.rows[rowIndex]?.[valueIndex]),
        ),
        COMMA,
      )}`,
  );
  const cells = relation.columns.map(([column, cell]) => {
    switch (cell.source) {
      case "image": {
        return sql`${image}.${sql.raw(column)}`;
      }
      case "revision": {
        return sql`${commit}.revision`;
      }
      case "operation": {
        return sql`
          CASE
            WHEN ${image}.deleted_at IS NOT NULL THEN 'delete'
            WHEN EXISTS (
              SELECT 1 FROM ${closed}
              WHERE ${keyMatches(closed, image)} AND ${closed}.deleted_at IS NULL
            ) THEN 'update'
            ELSE 'create'
          END
        `;
      }
      case "constant": {
        return cell.value;
      }
    }
  });
  return [
    sql`
      ${image} (${columnList(columns)}) AS (
        SELECT ${columnList(columns)} FROM ${table} WHERE FALSE
        UNION ALL ${sql.join(images, sql` UNION ALL `)}
      )
    `,
    sql`
      ${closed} AS (
        UPDATE ${table} AS stored
        SET recorded_to = ${commit}.revision
        FROM ${commit}, ${image}
        WHERE stored.graph_id = ${image}.graph_id
          AND ${keyMatches(sql`stored`, image)}
          AND stored.recorded_to = ${OPEN_REVISION_SQL}
        RETURNING ${sql.join(
          [...relation.keyColumns, "deleted_at"].map(
            (column) => sql`stored.${sql.raw(column)}`,
          ),
          COMMA,
        )}
      )
    `,
    sql`
      ${opened} AS (
        INSERT INTO ${table} (${columnList(relation.columns.map(([column]) => column))})
        SELECT ${sql.join(cells, COMMA)}
        FROM ${commit}, ${image}
        WHERE ${image}.history_id IS NOT NULL
      )
    `,
  ];
}

/** A lock the commit statement takes itself, before it touches the clock. */
export type EmbeddedClockLock = Readonly<{
  namespace: string;
  expression: (namespace: string, key: string) => SqlFragment;
}>;

export type RecordedCommitRequest = ClockAdvance &
  Readonly<{
    entries: RecordedCommitEntries;
    retainAnchor: boolean;
    lock: EmbeddedClockLock | undefined;
  }>;

/** Expression functions named by identity, so a template never outlives its lock. */
const LOCK_EXPRESSION_IDS = new WeakMap<object, number>();
let lockExpressionCount = 0;

function lockExpressionId(expression: object): number {
  const known = LOCK_EXPRESSION_IDS.get(expression);
  if (known !== undefined) return known;
  lockExpressionCount += 1;
  LOCK_EXPRESSION_IDS.set(expression, lockExpressionCount);
  return lockExpressionCount;
}

type CommitShape = Readonly<{
  parts: readonly CommitPartShape[];
  retainAnchor: boolean;
  /** The lock's expression over its key, and with it over one graph. */
  lock: SqlFragment | undefined;
}>;

function buildRecordedCommit(
  schema: SqlSchema,
  dialect: SqlDialect,
  { parts, retainAnchor, lock }: CommitShape,
): SqlTemplate<CommitInput> {
  const names = commitRelationNames(schema);
  const lockRelation = sql.raw(names.recorded_lock);
  const commit = sql.raw(names.recorded_commit);
  return createSqlTemplate((slot) => {
    const steps = [
      ...(lock === undefined ?
        []
      : [sql`${lockRelation} AS MATERIALIZED (SELECT ${lock} AS lock_token)`]),
      sql`${commit} AS (${clockAdvanceSql(
        schema,
        dialect,
        slot,
        (input) => input,
        lock === undefined ? undefined : lockRelation,
      )})`,
      ...(retainAnchor ?
        [
          sql`
            ${sql.raw(names.recorded_anchor)} AS (
              INSERT INTO ${recordedAnchorsTable(schema)} (graph_id, origin, revision, recorded_at)
              SELECT ${slot((input) => input.graphId)}, origin, revision, ${slot((input) => input.wallTime)}
              FROM ${commit}
            )
          `,
        ]
      : []),
      ...parts.flatMap((part, index) =>
        relationSteps(schema, slot, names, part, index),
      ),
    ];
    return sql`WITH ${sql.join(steps, COMMA)} SELECT revision, origin FROM ${commit}`;
  });
}

/**
 * A whole recorded commit in one statement: the clock lock, the clock advance,
 * the anchor, and every relation's closed and opened intervals.
 *
 * Every step after the advance reads `recorded_commit`, so when the advance
 * declines ({@link clockAdvanceSql}) no step writes anything and the statement
 * returns no row.
 *
 * All steps share the snapshot taken when the statement starts, before the
 * lock is granted. The advance does not read through it. The closes do: an
 * interval another transaction opened while this statement waited would be
 * missed and left open. A caller therefore embeds the lock only when that
 * cannot happen, because this transaction already excludes everyone else who
 * opens an interval of the graph, and otherwise takes it in an earlier statement. The
 * closes and opens cannot see each other's rows, so their order is free.
 */
export function recordedCommitStatement(
  schema: SqlSchema,
  dialect: SqlDialect,
  request: RecordedCommitRequest,
): SqlFragment {
  const { graphId, wallTime, entries, retainAnchor, lock } = request;
  const parts = [
    commitPart(RECORDED_NODES, graphId, entries.nodes),
    commitPart(RECORDED_EDGES, graphId, entries.edges),
    commitPart(RECORDED_IDENTITY_ASSERTIONS, graphId, entries.identity),
  ].filter((part) => part.rows.length > 0);
  const rowCount = parts.reduce((total, part) => total + part.rows.length, 0);
  const shape = parts
    .map((part) => `${part.relation.name}:${part.rows.length}`)
    .join(",");
  // The lock's spelling may compute with its key, so a statement that embeds
  // one is kept for its graph.
  const lockKey =
    lock === undefined ? "" : (
      `${lockExpressionId(lock.expression)}:${JSON.stringify([lock.namespace, graphId])}`
    );
  return cachedStatement(
    schema,
    `commit:${dialect}:${shape}:${retainAnchor}:${lockKey}`,
    rowCount,
    () =>
      buildRecordedCommit(schema, dialect, {
        parts: parts.map((part) => ({
          relation: part.relation,
          rowCount: part.rows.length,
        })),
        retainAnchor,
        lock: lock?.expression(lock.namespace, graphId),
      }),
  ).bind({ graphId, wallTime, parts });
}
