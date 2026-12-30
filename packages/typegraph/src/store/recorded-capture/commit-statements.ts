/**
 * The statements of a recorded commit, each built once per schema and shape.
 *
 * A shape is everything that changes a statement's text: the dialect, the
 * steps, and for a statement of one step how many rows it carries. Values never
 * change the text (a missing timestamp binds NULL), so the statements a store
 * runs on every commit are the same few texts, which is also what lets a
 * driver keep them prepared.
 */
import type {
  RecordedNodeDeleteProgram,
  RecordedWriteProgram,
} from "../../backend/capabilities/recorded-write";
import { type EdgeRow, type NodeRow } from "../../backend/types";
import { RECORDED_MAX_REVISION } from "../../core/temporal";
import { CompilerInvariantError } from "../../errors";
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
import {
  fitsOneStatement,
  jsonRow,
  type JsonRowColumn,
  jsonRows,
} from "../../utils/json-rows";
import { getOrCreateLru } from "../../utils/lru";
import { createDataKeyedBag } from "../../utils/object";
import { requireDefined } from "../../utils/presence";
import { chooseRelationNames } from "../../utils/relation-names";
import { isNotNullColumnViolation } from "../../utils/sql-errors";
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
 * Whether the graph's clock row is one the next revision can be taken from: it
 * has a usable origin, and a revision and wall time to advance.
 */
function clockAdvances(
  schema: SqlSchema,
  dialect: SqlDialect,
  graphId: () => SqlFragment,
): SqlFragment {
  const clock = schema.recordedClockTable;
  return sql`
    ${clock}.graph_id = ${graphId()}
      AND ${graphOrigin(schema, graphId)} <> ''
      AND ${clock}.revision >= ${sql.raw(String(RECORDED_MIN_REVISION))}
      AND ${clock}.revision < ${sql.raw(String(RECORDED_MAX_REVISION - 1))}
      AND ${clock}.recorded_at >= ${sql.raw(`'${RECORDED_MIN_TIME}'`)}
      AND ${getDialect(dialect).isOrderedWallTime(sql`${clock}.recorded_at`)}
  `;
}

function graphOrigin(
  schema: SqlSchema,
  graphId: () => SqlFragment,
): SqlFragment {
  return sql`(SELECT origin FROM ${schema.revisionOriginsTable} WHERE graph_id = ${graphId()})`;
}

/** {@link ClockAdvance}, each value as the SQL that stands for it. */
type ClockAdvanceSlots = Readonly<{
  graphId: () => SqlFragment;
  wallTime: () => SqlFragment;
}>;

/**
 * Advances a graph's clock by one revision from the row it finds, and returns
 * the revision and wall time it wrote, the time as the text an anchor stores,
 * with the graph's origin.
 *
 * It only ever updates the row. The engine re-reads a row it waited for, so
 * two writers never take one revision whatever either saw before, and it does
 * not find a row that was deleted meanwhile, so a statement that waited for a
 * clear cannot restart the clock under the origin the clear removed. The wall
 * time never falls below the stored one: a caller stamps its statement before
 * it waits, so the statement it waited for can carry a later one.
 *
 * It returns no row, and has written nothing, in every state it does not
 * decide: the graph has no clock or no usable origin yet, or the stored
 * revision or wall time is not one it can advance from. The portable
 * allocation then runs in full and initializes or refuses as it always has.
 *
 * `after` is a relation the row is joined to, for a lock that must be held
 * before the row is touched.
 */
function clockAdvanceSql(
  schema: SqlSchema,
  dialect: SqlDialect,
  { graphId, wallTime }: ClockAdvanceSlots,
  after?: SqlFragment,
): SqlFragment {
  const clock = schema.recordedClockTable;
  return sql`
    UPDATE ${clock}
    SET revision = ${clock}.revision + 1,
      recorded_at = CASE
        WHEN ${clock}.recorded_at > ${wallTime()} THEN ${clock}.recorded_at
        ELSE ${wallTime()}
      END
    ${after === undefined ? sql`` : sql`FROM ${after}`}
    WHERE ${clockAdvances(schema, dialect, graphId)}
    RETURNING revision, ${getDialect(dialect).wallTimeText(sql`${clock}.recorded_at`)} AS recorded_at, ${graphOrigin(schema, graphId)} AS origin
  `;
}

function clockAdvanceSlots<Input extends ClockAdvance>(
  slot: SqlTemplateSlot<Input>,
): ClockAdvanceSlots {
  return {
    graphId: () => slot((input) => input.graphId),
    wallTime: () => slot((input) => input.wallTime),
  };
}

function buildClockAdvance(
  schema: SqlSchema,
  dialect: SqlDialect,
): SqlTemplate<ClockAdvance> {
  return createSqlTemplate((slot) =>
    clockAdvanceSql(schema, dialect, clockAdvanceSlots(slot)),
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
  /** The kind the ids are recorded under, where it is one and is certain. */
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
  /** Whether each edge's open interval, if any, is under the kind its entry names. */
  edgeKindsCertain: boolean;
  identity: readonly CommitEntry<IdentityAssertionStorageRow>[];
}>;

export const NO_COMMIT_ENTRIES: RecordedCommitEntries = Object.freeze({
  nodes: [],
  edges: [],
  edgeKindsCertain: true,
  identity: [],
});

/**
 * `entry` as a JSON object over the relation's columns. A member left out reads
 * as NULL, so an entry that is only a key has no history id, which marks a row
 * that only closes.
 */
function entryJson<Row>(
  relation: RecordedRelation<Row>,
  graphId: string,
  entry: CommitEntry<Row>,
): string {
  const { image } = entry;
  if (image === undefined) {
    return jsonRow([["graph_id", graphId], ...Object.entries(entry.key)]);
  }
  return jsonRow(
    relation.columns.flatMap(([column, cell]): readonly JsonRowColumn[] => {
      if (cell.source !== "image") return [];
      const value = cell.read(image);
      return [
        [
          column,
          cell.json === true && value !== null ? { json: `${value}` } : value,
        ],
      ];
    }),
  );
}

/** A relation with this commit's rows. */
type CommitPart = CommitPartShape & Readonly<{ rows: readonly string[] }>;

function commitPart<Row>(
  relation: RecordedRelation<Row>,
  graphId: string,
  entries: readonly CommitEntry<Row>[],
  close: CommitPartShape["close"] = "last-interval",
): CommitPart {
  return {
    relation,
    close,
    rows: entries.map((entry) => entryJson(relation, graphId, entry)),
  };
}

/** The relations {@link recordedCommitStatement} introduces, by their plain names. */
const COMMIT_RELATIONS = [
  "recorded_lock",
  "recorded_commit",
  "recorded_anchor",
  "nodes_image",
  "nodes_last",
  "nodes_closed",
  "nodes_opened",
  "edges_image",
  "edges_last",
  "edges_closed",
  "edges_opened",
  "identity_image",
  "identity_last",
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

type CommitInput = ClockAdvance &
  Readonly<{
    /** The rows of each part, as the text of one JSON array. */
    rows: readonly string[];
  }>;

/** What fixes the text of a {@link CommitPart}'s steps. */
type CommitPartShape = Readonly<{
  relation: RecordedRelation<never>;
  /**
   * How the open interval of an entity is found: as the last one under its
   * indexed key, or, for a key that is not certain, as any open one of its id.
   */
  close: "last-interval" | "open-id";
}>;

/** What the steps that close and open one relation's intervals are called. */
type IntervalStepNames = Readonly<
  Record<"image" | "last" | "closed" | "opened" | "commit", string>
>;

function keysMatch(
  keyColumns: readonly string[],
  left: SqlFragment,
  right: SqlFragment,
): SqlFragment {
  return sql.join(
    keyColumns.map(
      (column) => sql`${left}.${sql.raw(column)} = ${right}.${sql.raw(column)}`,
    ),
    sql` AND `,
  );
}

/**
 * The images in `rows`, the text of {@link jsonRows}, as relation `name`. The
 * recorded relation's own row type names and types the columns. It is taken from
 * a query that reads no row, not from a cast, so that a relation that is missing
 * is reported as one, and not as an unknown type.
 */
function imageRelation(
  schema: SqlSchema,
  relation: RecordedRelation<never>,
  name: string,
  rows: SqlFragment,
): SqlFragment {
  const columns = columnList(imageColumns(relation));
  return sql`
    ${sql.raw(name)} (${columns}) AS (
      SELECT ${columns}
      FROM json_populate_recordset((SELECT stored FROM ${relation.table(schema)} AS stored WHERE FALSE), ${rows}::json)
    )
  `;
}

/**
 * The last interval of each row of `image` that has one. An open interval is
 * always the last, and only the index over the key and both revisions gives
 * this order, so the plan cannot turn to an index that reads all the graph has
 * recorded (see {@link lastIntervalEnd}).
 */
function lastIntervals(
  schema: SqlSchema,
  relation: RecordedRelation<never>,
  image: SqlFragment,
): SqlFragment {
  return sql`
    SELECT latest.* FROM ${image} CROSS JOIN LATERAL (
              SELECT history_id, recorded_to FROM ${relation.table(schema)} AS candidate
              WHERE ${keysMatch(["graph_id", ...relation.indexedKeyColumns], sql`candidate`, image)}
              ORDER BY candidate.recorded_from DESC, candidate.recorded_to DESC
              LIMIT 1
            ) AS latest
  `;
}

/**
 * Closes the open interval of each row of the image relation at the commit's
 * revision and opens the next one with the image. An image without a history id
 * only closes.
 *
 * `openedFrom` joins the images with the commit and the intervals closed at it,
 * and so decides what an image without either does: it opens nothing, or it
 * fails the statement on the column a revision fills.
 */
function intervalSteps(
  schema: SqlSchema,
  names: IntervalStepNames,
  { relation, close }: Pick<CommitPartShape, "relation" | "close">,
  openedFrom: (
    image: SqlFragment,
    commit: SqlFragment,
    closed: SqlFragment,
  ) => SqlFragment,
): readonly SqlFragment[] {
  const table = relation.table(schema);
  const image = sql.raw(names.image);
  const last = sql.raw(names.last);
  const closed = sql.raw(names.closed);
  const opened = sql.raw(names.opened);
  const commit = sql.raw(names.commit);
  const openInterval =
    close === "last-interval" ?
      sql`${last} WHERE stored.history_id = ${last}.history_id AND ${last}.recorded_to = ${OPEN_REVISION_SQL} AND stored.recorded_to IS NOT DISTINCT FROM ${last}.recorded_to`
    : sql`${image} WHERE ${keysMatch(["graph_id", ...relation.keyColumns], sql`stored`, image)} AND stored.recorded_to = ${OPEN_REVISION_SQL}`;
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
              WHERE ${keysMatch(relation.keyColumns, closed, image)} AND ${closed}.deleted_at IS NULL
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
    ...(close === "last-interval" ?
      [
        // Kept apart from the update, its row estimate stays at one per image,
        // which holds the update to the primary key.
        //
        // A kind removal holds the clock's lock alone, so it can close an
        // interval this statement read as open before it waited. The update
        // therefore checks the row it locks, in a form no index serves: as a
        // plain equality the open revision would lead the plan astray again.
        sql`
          ${last} AS MATERIALIZED (
            ${lastIntervals(schema, relation, image)}
          )
        `,
      ]
    : []),
    sql`
      ${closed} AS (
        UPDATE ${table} AS stored
        SET recorded_to = ${commit}.revision
        FROM ${commit}, ${openInterval}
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
        FROM ${openedFrom(image, commit, closed)}
        WHERE ${image}.history_id IS NOT NULL
      )
    `,
  ];
}

/**
 * The steps of one relation: its images, the intervals closed, those opened.
 *
 * The images arrive as one parameter, so the statement's text, and with it the
 * plan an engine keeps, is the same however many rows a commit has.
 */
function relationSteps(
  schema: SqlSchema,
  slot: SqlTemplateSlot<CommitInput>,
  names: CommitRelationNames,
  part: CommitPartShape,
  partIndex: number,
): readonly SqlFragment[] {
  const { relation } = part;
  const image = names[`${relation.name}_image`];
  return [
    imageRelation(
      schema,
      relation,
      image,
      slot((input) => input.rows[partIndex]),
    ),
    ...intervalSteps(
      schema,
      {
        image,
        last: names[`${relation.name}_last`],
        closed: names[`${relation.name}_closed`],
        opened: names[`${relation.name}_opened`],
        commit: names.recorded_commit,
      },
      part,
      (images, commit) => sql`${commit}, ${images}`,
    ),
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
        clockAdvanceSlots(slot),
        lock === undefined ? undefined : lockRelation,
      )})`,
      ...(retainAnchor ?
        [
          sql`
            ${sql.raw(names.recorded_anchor)} AS (
              INSERT INTO ${recordedAnchorsTable(schema)} (graph_id, origin, revision, recorded_at)
              SELECT ${slot((input) => input.graphId)}, origin, revision, recorded_at
              FROM ${commit}
            )
          `,
        ]
      : []),
      ...parts.flatMap((part, index) =>
        relationSteps(schema, slot, names, part, index),
      ),
    ];
    return sql`WITH ${sql.join(steps, COMMA)} SELECT revision, recorded_at, origin FROM ${commit}`;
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
 *
 * Returns `undefined` for rows of too much text ({@link fitsOneStatement}).
 */
export function recordedCommitStatement(
  schema: SqlSchema,
  dialect: SqlDialect,
  request: RecordedCommitRequest,
): SqlFragment | undefined {
  const { graphId, wallTime, entries, retainAnchor, lock } = request;
  const parts = [
    commitPart(RECORDED_NODES, graphId, entries.nodes),
    commitPart(
      RECORDED_EDGES,
      graphId,
      entries.edges,
      entries.edgeKindsCertain ? "last-interval" : "open-id",
    ),
    commitPart(RECORDED_IDENTITY_ASSERTIONS, graphId, entries.identity),
  ].filter((part) => part.rows.length > 0);
  if (!fitsOneStatement(parts.flatMap((part) => part.rows))) return undefined;
  const shape = parts
    .map((part) => `${part.relation.name}:${part.close}`)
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
    0,
    () =>
      buildRecordedCommit(schema, dialect, {
        parts: parts.map(({ relation, close }) => ({ relation, close })),
        retainAnchor,
        lock: lock?.expression(lock.namespace, graphId),
      }),
  ).bind({
    graphId,
    wallTime,
    rows: parts.map((part) => jsonRows(part.rows)),
  });
}

// ---------------------------------------------------------------------------
// A write with its commit in one statement
// ---------------------------------------------------------------------------

const RECORDED_WRITE_RELATIONS = [
  "schema_fence",
  "recorded_graph_lock",
  "recorded_clock_lock",
  "recorded_commit",
  "written_node",
  "written_edge",
  "claimed_node",
  "whole_batch",
  "recorded_deletion",
  "recorded_claim_wanted",
  "recorded_claim_input",
  "recorded_claim_holder",
  "projected_node",
  "recorded_anchor",
  "nodes_image",
  "nodes_last",
  "nodes_closed",
  "nodes_opened",
  "edges_image",
  "edges_last",
  "edges_closed",
  "edges_opened",
] as const;

export type RecordedWriteEntity = "node" | "edge";

/**
 * What a program writes, and for a node how many search and embedding rows it
 * writes beside it and whether a create owes a uniqueness claim. A batch of
 * creates has neither.
 */
export type RecordedWriteShape =
  | Readonly<{ action: "createBatch"; entity: "node" }>
  | Readonly<{
      action: "create";
      entity: "node";
      claims: boolean;
      projections: number;
    }>
  | Readonly<{ action: "create"; entity: "edge" }>
  | Readonly<{ action: "update"; entity: "node"; projections: number }>
  | Readonly<{ action: "update"; entity: "edge" }>;

/** The locks a write that commits itself takes, and when it may take them. */
export type RecordedWriteLocks = Readonly<{
  graph: SqlFragment;
  clock: SqlFragment;
  /** Whether the session is at the isolation capture admits. */
  admitted: SqlFragment;
}>;

/** What the programs of one graph have in common. */
export type RecordedWriteGraph = Readonly<{
  graphId: string;
  locks: RecordedWriteLocks;
  retainAnchor: boolean;
}>;

/** Replaces each bound value of `fragment` with a named placeholder. */
function liftConstants(
  fragment: SqlFragment,
  constants: Record<string, string | number>,
): SqlFragment {
  return sql.join(
    fragment.chunks.map((chunk) => {
      switch (chunk.kind) {
        case "text": {
          return sql.raw(chunk.value);
        }
        case "identifier": {
          return sql.identifier(chunk.value);
        }
        case "placeholder": {
          return sql.placeholder(chunk.value.name);
        }
        case "parameter": {
          const { value } = chunk;
          if (typeof value !== "string" && typeof value !== "number") {
            throw new CompilerInvariantError(
              "A recorded write program bound a value that is not a scalar.",
            );
          }
          const name = `recorded_constant_${Object.keys(constants).length}`;
          constants[name] = value;
          return sql.placeholder(name);
        }
      }
    }),
    sql.empty(),
  );
}

let recordedWriteProgramCount = 0;

type RecordedWriteNames = ReturnType<
  typeof chooseRelationNames<(typeof RECORDED_WRITE_RELATIONS)[number]>
>;

function boundGraph(graphId: string): () => SqlFragment {
  return () => sql`${graphId}`;
}

/**
 * Takes the graph's write lock while the schema fence holds, unless the write
 * could not be recorded: for want of a clock, or because `condition` fails.
 */
function lockGraph(
  schema: SqlSchema,
  dialect: SqlDialect,
  names: RecordedWriteNames,
  { graphId, locks }: RecordedWriteGraph,
  condition?: SqlFragment,
): SqlFragment {
  return sql`
    ${sql.identifier(names.recorded_graph_lock)} AS MATERIALIZED (
        SELECT ${locks.graph} AS lock_token FROM ${sql.identifier(names.schema_fence)}
        WHERE ${locks.admitted}
          AND EXISTS (
            SELECT 1 FROM ${schema.recordedClockTable}
            WHERE ${clockAdvances(schema, dialect, boundGraph(graphId))}
          )
          ${condition === undefined ? sql.empty() : sql`AND ${condition}`}
      )
  `;
}

/** Locks and advances the clock if `settled` has a row, and keeps the anchor. */
function advanceClock(
  schema: SqlSchema,
  dialect: SqlDialect,
  names: RecordedWriteNames,
  { graphId, locks, retainAnchor }: RecordedWriteGraph,
  settled: SqlFragment,
): readonly SqlFragment[] {
  const clockLock = sql.identifier(names.recorded_clock_lock);
  const commit = sql.identifier(names.recorded_commit);
  const advance = clockAdvanceSql(
    schema,
    dialect,
    {
      graphId: boundGraph(graphId),
      wallTime: () => sql.placeholder("timestamp"),
    },
    clockLock,
  );
  return [
    sql`
      ${clockLock} AS MATERIALIZED (
        SELECT ${locks.clock} AS lock_token FROM ${settled}
      )
    `,
    sql`${commit} AS (${advance})`,
    ...(retainAnchor ?
      [
        sql`
          ${sql.identifier(names.recorded_anchor)} AS (
            INSERT INTO ${recordedAnchorsTable(schema)} (graph_id, origin, revision, recorded_at)
            SELECT ${graphId}, origin, revision, recorded_at FROM ${commit}
          )
        `,
      ]
    : []),
  ];
}

/**
 * Where the last interval of the created row's id ends, or NULL when it has
 * none. An open interval is always the last one.
 *
 * Only the relation's index over its key and both revisions gives this order.
 * Asked for any open interval, an engine that plans the statement while the
 * relation is small finds every index equally cheap, and can keep one that
 * scans all the graph has recorded.
 */
function lastIntervalEnd(
  history: SqlFragment,
  graphId: () => SqlFragment,
): SqlFragment {
  return sql`
    (
        SELECT recorded_to FROM ${history}
        WHERE graph_id = ${graphId()}
          AND kind = ${sql.placeholder("kind")}
          AND id = ${sql.placeholder("id")}
        ORDER BY recorded_from DESC, recorded_to DESC
        LIMIT 1
      )
  `;
}

/** The column of an opened interval that only a clock advance can fill. */
const OPENED_REVISION_COLUMN = "recorded_from";

/**
 * Whether a recorded write failed because it had written its row and then had
 * no revision to open its interval at: another node holds a create's uniqueness
 * key, the clock row it saw was gone, or an update's row no longer had the
 * interval it saw. The interval's column refuses that, and the engine takes back
 * the whole statement.
 */
export function isRecordedWriteWithoutRevision(
  error: unknown,
  schema: SqlSchema,
  entity: RecordedWriteEntity,
): boolean {
  const { recordedNodes, recordedEdges } = schema.tables;
  return isNotNullColumnViolation(error, {
    table: entity === "node" ? recordedNodes : recordedEdges,
    column: OPENED_REVISION_COLUMN,
  });
}

/**
 * What a create or an update writes and waits for beside its row, to commit
 * itself: the graph's write lock before the row, and after it the clock's lock,
 * the clock advance, the anchor, and the row's interval. A transaction takes
 * them in the same order.
 *
 * Specified by specs/RecordedAutocommit.tla and specs/RecordedUpdate.tla. The
 * statement keeps the snapshot it started with across every wait. An insert
 * meets whoever holds the id now, and an edge's insert locks the latest version
 * of its endpoints; an update holds the latest version of its row to what it was
 * planned from. Everything after the row reads it, so a taken id, a deleted
 * endpoint or a row that changed writes nothing. The clock advance re-reads its
 * row; when that row is gone the statement fails
 * ({@link isRecordedWriteWithoutRevision}). A create that owes a uniqueness
 * claim makes it after its row, and goes on to the clock only as the key's
 * holder, so a claim refused by then fails the statement the same way. Search
 * and embedding rows come last before the clock: they wait for nobody, and an
 * index that is slow to maintain is not maintained under the clock's lock.
 *
 * A batch of creates is one relation of rows, sent as one value. An insert
 * leaves out a row whose id is taken and writes the others, so only a batch it
 * wrote whole goes on to the clock, and the rows of any other fail the statement
 * for want of a revision. That costs more than a decline and is left to an id
 * taken while the statement waited, or by a row no history store has written:
 * any other row has an open interval, deleted or not.
 *
 * A create closes no interval, so it declines when its snapshot has an open one
 * of the id, which an unrecorded delete leaves behind. An update closes the one
 * in its snapshot, and declines when there is none, which a row has that no
 * history store has written yet. It opens the next interval only if it closed
 * that one: an edge has no version, so one that was rewritten with equal props
 * while the statement waited can pass for the row the update was planned from,
 * and its open interval is then another.
 */
export function createRecordedWriteProgram(
  schema: SqlSchema,
  dialect: SqlDialect,
  graph: RecordedWriteGraph & Readonly<{ writes: RecordedWriteShape }>,
): RecordedWriteProgram {
  const { graphId, writes } = graph;
  const isBatch = writes.action === "createBatch";
  const isCreate = isBatch || writes.action === "create";
  const relation: RecordedRelation<never> =
    writes.entity === "node" ? RECORDED_NODES : RECORDED_EDGES;
  const projections =
    writes.entity === "node" && writes.action !== "createBatch" ?
      writes.projections
    : 0;
  const claims =
    writes.action === "create" && writes.entity === "node" && writes.claims;
  const projectionNames = Array.from(
    { length: projections },
    (_, index) => `node_projection_${index}` as const,
  );
  const names = chooseRelationNames(Object.values(schema.tables), [
    ...RECORDED_WRITE_RELATIONS,
    ...projectionNames,
  ]);
  const commit = sql.identifier(names.recorded_commit);
  const writtenName =
    writes.entity === "node" ? names.written_node : names.written_edge;
  const written = sql.identifier(writtenName);
  const settled = sql.identifier(
    isBatch ? names.whole_batch
    : projections > 0 ? names.projected_node
    : claims ? names.claimed_node
    : writtenName,
  );
  const history = relation.table(schema);
  const batch = sql.identifier(names.nodes_image);
  const boundGraphId = boundGraph(graphId);
  const imageCell = (column: string) =>
    column === "history_id" ?
      isBatch ? sql`${batch}.history_id`
      : sql.placeholder("historyId")
    : sql`${written}.${sql.raw(column)}`;

  /** Opens the first interval of a row that has none open. */
  function firstInterval(): readonly SqlFragment[] {
    const opened =
      writes.entity === "node" ? names.nodes_opened : names.edges_opened;
    const cells = relation.columns.map(([column, cell]) => {
      switch (cell.source) {
        case "image": {
          return imageCell(column);
        }
        case "revision": {
          return sql`${commit}.revision`;
        }
        case "operation": {
          return sql.raw("'create'");
        }
        case "constant": {
          return cell.value;
        }
      }
    });
    return [
      sql`
        ${sql.identifier(opened)} AS (
          INSERT INTO ${history} (${columnList(relation.columns.map(([column]) => column))})
          SELECT ${sql.join(cells, COMMA)}
          FROM ${written}
          ${isBatch ? sql`JOIN ${batch} ON ${keysMatch(relation.keyColumns, written, batch)}` : sql.empty()}
          LEFT JOIN ${commit} ON TRUE
        )
      `,
    ];
  }

  /** Ends the row's open interval and opens the next. */
  function nextInterval(): readonly SqlFragment[] {
    const columns = imageColumns(relation);
    const prefix = writes.entity === "node" ? "nodes" : "edges";
    const image = names[`${prefix}_image`];
    return [
      sql`
        ${sql.identifier(image)} (${columnList(columns)}) AS (
          SELECT ${sql.join(
            columns.map((column) => imageCell(column)),
            COMMA,
          )} FROM ${written}
        )
      `,
      ...intervalSteps(
        schema,
        {
          image,
          last: names[`${prefix}_last`],
          closed: names[`${prefix}_closed`],
          opened: names[`${prefix}_opened`],
          commit: names.recorded_commit,
        },
        { relation, close: "last-interval" },
        (images, opensAt, closed) =>
          sql`${images} LEFT JOIN ${opensAt} ON EXISTS (SELECT 1 FROM ${closed})`,
      ),
    ];
  }

  const lastEnd = lastIntervalEnd(history, boundGraphId);
  const intervalAdmits =
    isBatch ?
      sql`
        NOT EXISTS (
            SELECT 1 FROM (${lastIntervals(schema, relation, batch)}) AS last
            WHERE last.recorded_to = ${OPEN_REVISION_SQL}
          )
      `
    : isCreate ? sql`${lastEnd} IS DISTINCT FROM ${OPEN_REVISION_SQL}`
    : sql`${lastEnd} = ${OPEN_REVISION_SQL}`;
  const constants = createDataKeyedBag<string | number>();
  const before = liftConstants(
    sql`
      ${isBatch ? sql`${imageRelation(schema, relation, names.nodes_image, sql.placeholder("rows"))},` : sql.empty()}
      ${lockGraph(schema, dialect, names, graph, intervalAdmits)}
    `,
    constants,
  );
  const after = liftConstants(
    sql.join(
      [
        ...(isBatch ?
          [
            sql`
              ${settled} AS MATERIALIZED (
                SELECT count(*) AS rows FROM ${written}
                HAVING count(*) = (SELECT count(*) FROM ${batch})
              )
            `,
          ]
        : []),
        ...advanceClock(schema, dialect, names, graph, settled),
        ...(isCreate ? firstInterval() : nextInterval()),
      ],
      COMMA,
    ),
    constants,
  );
  recordedWriteProgramCount += 1;
  return Object.freeze({
    key: String(recordedWriteProgramCount),
    constants: Object.freeze(constants),
    fence: names.schema_fence,
    before,
    admission: names.recorded_graph_lock,
    written: writtenName,
    batch: isBatch ? names.nodes_image : undefined,
    claim:
      claims ?
        {
          wanted: names.recorded_claim_wanted,
          input: names.recorded_claim_input,
          holder: names.recorded_claim_holder,
          claimed: names.claimed_node,
        }
      : undefined,
    projections:
      projections > 0 ?
        {
          written: projectionNames.map((name) => requireDefined(names[name])),
          projected: names.projected_node,
        }
      : undefined,
    after,
  });
}

/**
 * What a restricting delete of nodes takes and writes beside its rows, in its
 * two statements. See specs/NodeDelete.tla.
 *
 * The first statement holds the graph's lock from before it tombstones a row, so
 * every interval the second reads is current. The second finds the rows by their
 * deletion time, which a node closed in the same millisecond shares. That node's
 * open interval says already that it is deleted, and it is not recorded again. A
 * node without an open interval has none that a history store wrote, and gets its
 * first.
 *
 * Without a revision the second statement fails
 * ({@link isRecordedWriteWithoutRevision}), and with it the tombstones.
 */
export function createRecordedNodeDeleteProgram(
  schema: SqlSchema,
  dialect: SqlDialect,
  graph: RecordedWriteGraph,
): RecordedNodeDeleteProgram {
  const relation: RecordedRelation<never> = RECORDED_NODES;
  const names = chooseRelationNames(
    Object.values(schema.tables),
    RECORDED_WRITE_RELATIONS,
  );
  const deleted = sql.identifier(names.written_node);
  const image = sql.identifier(names.nodes_image);
  const columns = imageColumns(relation);
  const constants = createDataKeyedBag<string | number>();
  const before = liftConstants(
    lockGraph(schema, dialect, names, graph),
    constants,
  );
  const after = liftConstants(
    sql.join(
      [
        sql`
          ${image} (${columnList(columns)}) AS MATERIALIZED (
            SELECT ${sql.join(
              columns.map((column) => sql`${deleted}.${sql.raw(column)}`),
              COMMA,
            )} FROM ${deleted}
            WHERE NOT EXISTS (
              SELECT 1 FROM (
                SELECT recorded_to, deleted_at FROM ${relation.table(schema)} AS candidate
                WHERE ${keysMatch(["graph_id", ...relation.indexedKeyColumns], sql`candidate`, deleted)}
                ORDER BY candidate.recorded_from DESC, candidate.recorded_to DESC
                LIMIT 1
              ) AS latest
              WHERE latest.recorded_to = ${OPEN_REVISION_SQL} AND latest.deleted_at IS NOT NULL
            )
          )
        `,
        sql`${sql.identifier(names.recorded_deletion)} AS MATERIALIZED (SELECT 1 FROM ${image} LIMIT 1)`,
        ...advanceClock(
          schema,
          dialect,
          names,
          graph,
          sql.identifier(names.recorded_deletion),
        ),
        ...intervalSteps(
          schema,
          {
            image: names.nodes_image,
            last: names.nodes_last,
            closed: names.nodes_closed,
            opened: names.nodes_opened,
            commit: names.recorded_commit,
          },
          { relation, close: "last-interval" },
          (images, commit) => sql`${images} LEFT JOIN ${commit} ON TRUE`,
        ),
      ],
      COMMA,
    ),
    constants,
  );
  return Object.freeze({
    constants: Object.freeze(constants),
    fence: names.schema_fence,
    before,
    admission: names.recorded_graph_lock,
    deleted: names.written_node,
    after,
  });
}
