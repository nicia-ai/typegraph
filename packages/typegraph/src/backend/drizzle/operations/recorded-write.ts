/**
 * The one-statement writes that record their history
 * (`../../capabilities/recorded-write`), on PostgreSQL.
 */
import { getTableName, type Placeholder, type SQL, sql } from "drizzle-orm";

import { CompilerInvariantError } from "../../../errors";
import {
  rebindSqlParameters,
  renderSql,
  sql as portableSql,
  type SqlFragment,
} from "../../../query/sql-fragment";
import { fitsOneStatement, jsonRow, jsonRows } from "../../../utils/json-rows";
import { requireDefined } from "../../../utils/presence";
import {
  type RecordedEdgeCreateInput,
  type RecordedEdgeUpdateInput,
  type RecordedNodeBatchCreateInput,
  type RecordedNodeCreateInput,
  type RecordedNodeDeleteInput,
  type RecordedNodeUpdateInput,
  type RecordedWriteClaimRelations,
  type RecordedWriteProgram,
  type RecordedWriteProjectionRelations,
  type RecordedWriteValues,
} from "../../capabilities/recorded-write";
import {
  REVISION_JOURNAL_ENTITY,
  type RevisionJournalEntity,
} from "../../revision-journal";
import type { SchemaWriteFenceParams } from "../../types";
import { postgresIdentifierRegclassName } from "../ddl";
import { toDrizzleSql } from "../execution/types";
import { revisionChangeTriggerName } from "../revision-change-trigger-name";
import { buildAtomicDeletedNodeClaimReleaseWithSchemaFence } from "./atomic-node-claims";
import type { StatementCompiler } from "./bound-statement";
import {
  buildInsertEdgeIfAbsentFromRelation,
  buildReviseEdge,
  edgeInsertStoredValues,
  liveEndpointLockOrder,
  plannedEdgeRow,
} from "./edges";
import {
  buildNodeDeleteRestriction,
  buildTombstoneOf,
} from "./node-delete-program";
import {
  buildNodeProjections,
  type NodeProjectionWriters,
} from "./node-projections";
import {
  buildInsertNodeIfAbsentFromRelation,
  buildInsertNodesIfAbsentFromRelation,
  buildLockNodeIds,
  buildUpdateNode,
  nodeInsertRow,
  nodeInsertValues,
  nodeUpdateShape,
} from "./nodes";
import type { RowLockClause, Tables } from "./shared";
import { statementRelationNames } from "./statement-relation-names";
import {
  type BoundValue,
  createStatementTemplates,
} from "./statement-templates";
import {
  buildForeignClaimHoldersFromSource,
  buildInsertUniqueFromSource,
} from "./uniques";

/**
 * A few programs, the four validity shapes of an insert, the two orders of an
 * edge's endpoints and a kind's own embedding tables, with room to spare.
 */
const MAX_RECORDED_WRITE_TEMPLATES = 256;

type RecordedWriteEntity = Exclude<RevisionJournalEntity, "identity">;

type RecordedWriteFields = RecordedWriteValues &
  Readonly<{ schemaGraphId: string; schemaVersion: number }>;

type NamedValues = Readonly<
  Record<string, BoundValue | Placeholder | undefined>
>;

/** A program's static SQL with each named placeholder bound from `values`. */
function bindProgramSql(fragment: SqlFragment, values: NamedValues): SQL {
  return sql.join(
    fragment.chunks.map((chunk) =>
      chunk.kind === "placeholder" ?
        sql`${values[chunk.value.name]}`
      : toDrizzleSql({ ...fragment, chunks: [chunk] }, "postgres"),
    ),
  );
}

/**
 * Whether the revision journal's trigger is on the entity's relation. It reads the
 * graph's clock when the statement ends, where one statement has already
 * advanced it, so it would journal the change one revision late. The relation
 * is locked before the statement's snapshot is taken and installing a trigger
 * conflicts with that lock, so a trigger that will fire is one this read sees.
 */
function hasRevisionJournalTrigger(
  tables: Tables,
  entity: RecordedWriteEntity,
): SQL {
  const table = getTableName(entity === "node" ? tables.nodes : tables.edges);
  const trigger = revisionChangeTriggerName(
    REVISION_JOURNAL_ENTITY[entity],
    table,
  );
  const relation = postgresIdentifierRegclassName(table);
  return sql.raw(
    `EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = to_regclass(${sqlText(relation)}) AND tgname = ${sqlText(trigger)})`,
  );
}

function sqlText(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

/** In the reply of a write that wrote nothing: whether the trigger is on. */
const JOURNALED_COLUMN = "declined_journaled";

/** What a row of a write's reply says: a row it wrote, or why it declined. */
export function readRecordedWriteReply(
  reply: Record<string, unknown>,
):
  | Readonly<{ row: Record<string, unknown> }>
  | Readonly<{ journaled: boolean }> {
  return typeof reply["id"] === "string" ?
      { row: reply }
    : { journaled: reply[JOURNALED_COLUMN] === true };
}

/** The claim a create owes, as the relation the claim builders read. */
function wantedClaim(
  relations: RecordedWriteClaimRelations,
  values: NamedValues,
): SQL {
  return sql`
    ${sql.identifier(relations.wanted)} AS (
      SELECT 0 AS ordinal, ${values["graphId"]} AS graph_id,
        ${values["claimAxis"]} AS axis,
        ${values["claimConstraint"]} AS constraint_name,
        ${values["claimKey"]} AS key, ${values["id"]} AS node_id,
        ${values["kind"]} AS concrete_kind
    ),
  `;
}

/**
 * Declines a create whose key another node holds already. The claim itself
 * finds that too, but only by failing the statement, and a client's pool can
 * drop a connection on which a statement failed. What is left to it is a key
 * that was taken while the statement waited.
 */
function wantedClaimIsFree(
  tables: Tables,
  relations: RecordedWriteClaimRelations,
): SQL {
  return sql`AND NOT EXISTS (${buildForeignClaimHoldersFromSource(tables, relations.wanted)})`;
}

/**
 * Claims the inserted row's uniqueness key and yields the row, as `claimed`, if
 * it now holds it. The claim follows the row, as it does in a transaction. Both
 * are made by the time the holder is known, so the program fails the statement
 * when the holder is another node.
 */
function claimInsertedRow(
  tables: Tables,
  insertedName: string,
  relations: RecordedWriteClaimRelations,
): SQL {
  const inserted = sql.identifier(insertedName);
  const wanted = sql.identifier(relations.wanted);
  const holder = sql.identifier(relations.holder);
  return sql`
    ${sql.identifier(relations.input)} AS (
      SELECT ${wanted}.* FROM ${wanted} JOIN ${inserted} ON TRUE
    ), ${holder} AS (${buildInsertUniqueFromSource(tables, "postgres", relations.input)}),
    ${sql.identifier(relations.claimed)} AS MATERIALIZED (
      SELECT ${inserted}.* FROM ${inserted}
      JOIN ${holder} ON ${holder}.node_id = ${inserted}.id
        AND ${holder}.concrete_kind = ${inserted}.kind
    ),
  `;
}

/** A projection's statement, with a name for each value it binds. */
type LiftedProjection = Readonly<{
  fragment: SqlFragment;
  /** What decides the statement's text, which is the text. */
  text: string;
  bound: readonly (readonly [name: string, value: BoundValue])[];
}>;

function liftProjection(
  fragment: SqlFragment,
  ordinal: number,
): LiftedProjection {
  const { sql: text, params } = renderSql(fragment, "postgres");
  return {
    fragment,
    text,
    // A strategy may bind a value that is not a scalar. `bindFields` then builds
    // the statement for the call instead of reusing one.
    bound: params.map((value, index) => [
      `projection_${ordinal}_${index}`,
      value as BoundValue,
    ]),
  };
}

/** Writes the projections of the one row of `source`, then yields it. */
function projectRow(
  source: string,
  relations: RecordedWriteProjectionRelations,
  projections: readonly LiftedProjection[],
  values: NamedValues,
): SQL {
  const row = sql.identifier(source);
  const written = projections.map(({ fragment, bound }, index) => {
    const statement = bindProgramSql(
      rebindSqlParameters(
        fragment,
        bound.map(([name]) => portableSql.placeholder(name)),
      ),
      values,
    );
    return sql`${sql.identifier(requireDefined(relations.written[index]))} AS (${statement})`;
  });
  // A projection that deletes returns no row, so each is joined, not required.
  const joins = relations.written.map(
    (name) => sql`LEFT JOIN ${sql.identifier(name)} ON TRUE`,
  );
  return sql`
    ${sql.join(written, sql`, `)},
    ${sql.identifier(relations.projected)} AS MATERIALIZED (
      SELECT ${row}.* FROM ${row} ${sql.join(joins, sql` `)}
    ),
  `;
}

/** The relation projections are drawn from: the row, holding the key a create owes. */
function projectionSource(program: RecordedWriteProgram): string {
  return program.claim?.claimed ?? program.written;
}

/** What decides the text of a statement that writes `projections`. */
function projectedShape(
  program: RecordedWriteProgram,
  projections: readonly LiftedProjection[],
): string {
  return [program.key, ...projections.map(({ text }) => text)].join("\n");
}

function projectedValues(
  projections: readonly LiftedProjection[],
): Readonly<Record<string, BoundValue>> {
  return Object.fromEntries(projections.flatMap(({ bound }) => bound));
}

/** The schema fence of a write, which holds while no journal trigger is on. */
function unjournaledSchemaFence(
  tables: Tables,
  entity: RecordedWriteEntity,
  values: NamedValues,
  condition: SQL = sql.empty(),
): SQL {
  const { schemaVersions } = tables;
  return sql`
    SELECT ${schemaVersions.version}
      FROM ${schemaVersions}
      WHERE ${schemaVersions.graphId} = ${values["schemaGraphId"]}
        AND ${schemaVersions.version} = ${values["schemaVersion"]}
        AND ${schemaVersions.isActive} = TRUE
        AND NOT ${hasRevisionJournalTrigger(tables, entity)}
        ${condition}
      FOR SHARE
  `;
}

/** Builds the statement, over values or over the placeholders of a template. */
function buildRecordedWrite(
  tables: Tables,
  entity: RecordedWriteEntity,
  program: RecordedWriteProgram,
  write: SQL,
  values: NamedValues,
  projections: readonly LiftedProjection[] = [],
): SQL {
  const { claim } = program;
  return sql`
    WITH ${claim === undefined ? sql.empty() : wantedClaim(claim, values)}
    ${sql.identifier(program.fence)} AS MATERIALIZED (
      ${unjournaledSchemaFence(tables, entity, values, claim === undefined ? undefined : wantedClaimIsFree(tables, claim))}
    ), ${bindProgramSql(program.before, values)},
    ${sql.identifier(program.written)} AS MATERIALIZED (${write}), ${claim === undefined ? sql.empty() : claimInsertedRow(tables, program.written, claim)}
    ${program.projections === undefined ? sql.empty() : projectRow(projectionSource(program), program.projections, projections, values)}
    ${bindProgramSql(program.after, values)}
    SELECT written.*,
      CASE WHEN written.id IS NULL THEN ${hasRevisionJournalTrigger(tables, entity)} END
        AS ${sql.identifier(JOURNALED_COLUMN)}
    FROM (SELECT 1) AS attempt
    LEFT JOIN ${sql.identifier(program.written)} AS written ON TRUE
  `;
}

export type RecordedWriteStatements = Readonly<{
  node: (input: RecordedNodeCreateInput, timestamp: string) => SQL;
  /** `undefined` for rows of too much text ({@link fitsOneStatement}). */
  nodes: (
    input: RecordedNodeBatchCreateInput,
    timestamp: string,
  ) => SQL | undefined;
  edge: (input: RecordedEdgeCreateInput, timestamp: string) => SQL;
  nodeUpdate: (input: RecordedNodeUpdateInput, timestamp: string) => SQL;
  edgeUpdate: (input: RecordedEdgeUpdateInput, timestamp: string) => SQL;
}>;

/** What the statements of both entities bind beside the row's stored values. */
function recordedFields(
  {
    historyId,
    schemaFence,
  }: Readonly<{ historyId: string; schemaFence: SchemaWriteFenceParams }>,
  row: Readonly<{ kind: string; id: string }>,
  timestamp: string,
): RecordedWriteFields {
  return {
    kind: row.kind,
    id: row.id,
    timestamp,
    historyId,
    schemaGraphId: schemaFence.graphId,
    schemaVersion: schemaFence.expectedVersion,
  };
}

/** The statements for an input, rendered once per program and shape. */
export function createRecordedWriteStatements(
  tables: Tables,
  compile: StatementCompiler,
  endpointLock: RowLockClause,
  projectionWriters: NodeProjectionWriters,
): RecordedWriteStatements {
  const { bindFields } = createStatementTemplates(
    compile,
    MAX_RECORDED_WRITE_TEMPLATES,
  );

  /** The projections of a node, which its program must have a place for. */
  function carriedProjections(
    {
      params,
      projections,
      program,
    }: RecordedNodeCreateInput | RecordedNodeUpdateInput,
    claim: RecordedNodeCreateInput["claim"],
    timestamp: string,
  ): readonly LiftedProjection[] {
    const carried = buildNodeProjections(
      projectionWriters,
      params,
      projections,
      projectionSource(program),
      timestamp,
    )?.map((fragment, ordinal) => liftProjection(fragment, ordinal));
    if (
      (claim === undefined) !== (program.claim === undefined) ||
      carried?.length !== (program.projections?.written.length ?? 0)
    ) {
      throw new CompilerInvariantError(
        "A recorded write was given a program that does not match its claim and projections.",
        { graphId: params.graphId, kind: params.kind },
      );
    }
    return carried;
  }

  return {
    node(input, timestamp) {
      const { params, claim, program } = input;
      const projections = carriedProjections(input, claim, timestamp);
      const stored = nodeInsertValues(params, timestamp);
      return bindFields(
        projectedShape(program, projections),
        {
          ...program.constants,
          ...projectedValues(projections),
          ...stored,
          ...recordedFields(input, input.params, timestamp),
          claimAxis: claim?.axis,
          claimConstraint: claim?.constraintName,
          claimKey: claim?.key,
        },
        (values: NamedValues) =>
          buildRecordedWrite(
            tables,
            "node",
            program,
            buildInsertNodeIfAbsentFromRelation(
              tables,
              stored,
              program.admission,
              values,
            ),
            values,
            projections,
          ),
      );
    },
    nodes({ creates, schemaFence, program }, timestamp) {
      const rows = creates.map(({ params, historyId }) =>
        jsonRow([
          ["history_id", historyId],
          ...nodeInsertRow(params, timestamp),
        ]),
      );
      if (!fitsOneStatement(rows)) return;
      const batch = requireDefined(program.batch);
      return bindFields(
        program.key,
        {
          ...program.constants,
          rows: jsonRows(rows),
          timestamp,
          schemaGraphId: schemaFence.graphId,
          schemaVersion: schemaFence.expectedVersion,
        },
        (values: NamedValues) =>
          buildRecordedWrite(
            tables,
            "node",
            program,
            buildInsertNodesIfAbsentFromRelation(
              tables,
              batch,
              program.admission,
            ),
            values,
          ),
      );
    },
    edge(input, timestamp) {
      const { params, program } = input;
      const lockOrder = liveEndpointLockOrder(params);
      return bindFields(
        `${program.key}:${lockOrder.join(">")}`,
        {
          ...program.constants,
          ...edgeInsertStoredValues(params, timestamp),
          ...recordedFields(input, input.params, timestamp),
        },
        (values) =>
          buildRecordedWrite(
            tables,
            "edge",
            program,
            buildInsertEdgeIfAbsentFromRelation(
              tables,
              values,
              program.admission,
              endpointLock(lockOrder),
            ),
            values,
          ),
      );
    },
    nodeUpdate(input, timestamp) {
      const { program } = input;
      const params = { ...input.params, incrementVersion: true };
      const projections = carriedProjections(input, undefined, timestamp);
      const shape = nodeUpdateShape(params, timestamp);
      return bindFields(
        projectedShape(program, projections),
        {
          ...program.constants,
          ...projectedValues(projections),
          ...recordedFields(input, input.params, timestamp),
          graphId: params.graphId,
          props: JSON.stringify(params.props),
          expectedVersion: params.expectedVersion,
          expectedProps: params.expectedProps,
        },
        (values: NamedValues) =>
          buildRecordedWrite(
            tables,
            "node",
            program,
            buildUpdateNode(
              tables,
              params,
              timestamp,
              values,
              shape,
              program.admission,
            ),
            values,
            projections,
          ),
      );
    },
    edgeUpdate(input, timestamp) {
      const { program, revision } = input;
      return bindFields(
        program.key,
        {
          ...program.constants,
          ...plannedEdgeRow(revision.existing),
          ...recordedFields(input, revision.existing, timestamp),
          graphId: revision.existing.graph_id,
          props:
            revision.action === "update" ?
              JSON.stringify(revision.props)
            : undefined,
        },
        (values) =>
          buildRecordedWrite(
            tables,
            "edge",
            program,
            buildReviseEdge(tables, values, program.admission),
            values,
          ),
      );
    },
  };
}

/** The reply of the first statement of a recorded node delete. */
export type RecordedNodeTombstoneReply = Readonly<{
  admitted: boolean;
  journaled: boolean;
  tombstoned: number;
}>;

/**
 * The two statements of a delete of nodes that records its history: the locks
 * and the tombstones, then, from a snapshot taken once the locks are held, the
 * restriction, the claims and the history. They are the statements of
 * `node-delete-program.ts` with the Store's half around them.
 */
export function buildRecordedNodeDelete(
  tables: Tables,
  rowLock: RowLockClause,
  { graphId, kind, deletes, schemaFence, program }: RecordedNodeDeleteInput,
  timestamp: string,
): Readonly<{ tombstone: SQL; completion: SQL }> {
  const { nodes } = tables;
  const ids = deletes.map(({ id }) => id);
  const input = { graphId, kind, ids, schemaFence };
  const values: NamedValues = {
    ...program.constants,
    timestamp,
    schemaGraphId: schemaFence.graphId,
    schemaVersion: schemaFence.expectedVersion,
  };
  const names = statementRelationNames(tables, [
    "tg_locked_nodes",
    "tg_tombstoned_nodes",
    "tg_restriction",
    "tg_claim_release",
    "tg_planned_deletes",
  ]);
  const locked = sql.identifier(names.tg_locked_nodes);
  const tombstoned = sql.identifier(names.tg_tombstoned_nodes);
  const released = sql.identifier(names.tg_claim_release);
  const planned = sql.identifier(names.tg_planned_deletes);
  const admission = sql.identifier(program.admission);
  const planRows = jsonRows(
    deletes.map(({ id, historyId }) =>
      jsonRow([
        ["id", id],
        ["history_id", historyId],
      ]),
    ),
  );
  return {
    tombstone: sql`
      WITH ${sql.identifier(program.fence)} AS MATERIALIZED (
        ${unjournaledSchemaFence(tables, "node", values)}
      ), ${bindProgramSql(program.before, values)},
      ${locked} AS (${buildLockNodeIds(
        tables,
        "postgres",
        graphId,
        kind,
        ids,
        rowLock,
        sql`${nodes.deletedAt} IS NULL AND EXISTS (SELECT 1 FROM ${admission})`,
      )}),
      ${tombstoned} AS (${buildTombstoneOf(tables, input, timestamp, locked)})
      SELECT EXISTS (SELECT 1 FROM ${admission}) AS "admitted",
        ${hasRevisionJournalTrigger(tables, "node")} AS "journaled",
        (SELECT count(*)::int FROM ${tombstoned}) AS "tombstoned"
    `,
    // The claims are released before the clock is locked, as in a transaction.
    completion: sql`
      WITH ${sql.identifier(names.tg_restriction)} AS (${buildNodeDeleteRestriction(tables, input, timestamp)}),
      ${released} AS (
        ${buildAtomicDeletedNodeClaimReleaseWithSchemaFence(tables, { graphId, kind, ids, timestamp }, schemaFence, sql`FOR SHARE`)}
        RETURNING 1
      ),
      ${sql.identifier(program.deleted)} AS MATERIALIZED (
        SELECT ${nodes}.*, ${planned}.history_id
        FROM ${nodes}
        JOIN json_to_recordset(${planRows}::json) AS ${planned}(id text, history_id text)
          ON ${planned}.id = ${nodes.id}
        WHERE ${nodes.graphId} = ${graphId}
          AND ${nodes.kind} = ${kind}
          AND ${nodes.id} IN (${sql.join(
            ids.map((id) => sql`${id}`),
            sql`, `,
          )})
          AND ${nodes.deletedAt} = ${timestamp}
          AND (SELECT count(*) FROM ${released}) >= 0
      ),
      ${bindProgramSql(program.after, values)}
      SELECT 1 AS "completed"
    `,
  };
}
