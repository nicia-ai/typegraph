/**
 * The one-statement creates that record their history
 * (`../../capabilities/recorded-create`), on PostgreSQL.
 */
import { getTableName, type Placeholder, type SQL, sql } from "drizzle-orm";

import { CompilerInvariantError } from "../../../errors";
import {
  rebindSqlParameters,
  renderSql,
  sql as portableSql,
  type SqlFragment,
} from "../../../query/sql-fragment";
import { requireDefined } from "../../../utils/presence";
import {
  type RecordedCreateClaimRelations,
  type RecordedCreateProgram,
  type RecordedCreateProjectionRelations,
  type RecordedCreateValues,
  type RecordedEdgeCreateInput,
  type RecordedNodeCreateInput,
} from "../../capabilities/recorded-create";
import {
  REVISION_JOURNAL_ENTITY,
  type RevisionJournalEntity,
} from "../../revision-journal";
import { postgresIdentifierRegclassName } from "../ddl";
import { toDrizzleSql } from "../execution/types";
import { revisionChangeTriggerName } from "../revision-change-trigger-name";
import type { StatementCompiler } from "./bound-statement";
import {
  buildInsertEdgeIfAbsentFromRelation,
  edgeInsertStoredValues,
  liveEndpointLockOrder,
} from "./edges";
import {
  buildNodeProjections,
  type NodeProjectionWriters,
} from "./node-projections";
import { buildInsertNodeIfAbsentFromRelation, nodeInsertValues } from "./nodes";
import type { RowLockClause, Tables } from "./shared";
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
const MAX_RECORDED_CREATE_TEMPLATES = 256;

type RecordedCreateEntity = Exclude<RevisionJournalEntity, "identity">;

type RecordedCreateFields = RecordedCreateValues &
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
  entity: RecordedCreateEntity,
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

/** In the reply of a create that inserted nothing: whether the trigger is on. */
const JOURNALED_COLUMN = "declined_journaled";

/** What a create's one row says: the row it inserted, or why it declined. */
export function readRecordedCreateReply(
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
  relations: RecordedCreateClaimRelations,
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
  relations: RecordedCreateClaimRelations,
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
  relations: RecordedCreateClaimRelations,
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
  relations: RecordedCreateProjectionRelations,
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

/** The relation a create's projections are drawn from: its row, holding its key. */
function projectionSource(program: RecordedCreateProgram): string {
  return program.claim?.claimed ?? program.inserted;
}

/** Builds the statement, over values or over the placeholders of a template. */
function buildRecordedCreate(
  tables: Tables,
  entity: RecordedCreateEntity,
  program: RecordedCreateProgram,
  insert: SQL,
  values: NamedValues,
  projections: readonly LiftedProjection[] = [],
): SQL {
  const { claim } = program;
  const { schemaVersions } = tables;
  return sql`
    WITH ${claim === undefined ? sql.empty() : wantedClaim(claim, values)}
    ${sql.identifier(program.fence)} AS MATERIALIZED (
      SELECT ${schemaVersions.version}
      FROM ${schemaVersions}
      WHERE ${schemaVersions.graphId} = ${values["schemaGraphId"]}
        AND ${schemaVersions.version} = ${values["schemaVersion"]}
        AND ${schemaVersions.isActive} = TRUE
        AND NOT ${hasRevisionJournalTrigger(tables, entity)}
        ${claim === undefined ? sql.empty() : wantedClaimIsFree(tables, claim)}
      FOR SHARE
    ), ${bindProgramSql(program.before, values)},
    ${sql.identifier(program.inserted)} AS MATERIALIZED (${insert}), ${claim === undefined ? sql.empty() : claimInsertedRow(tables, program.inserted, claim)}
    ${program.projections === undefined ? sql.empty() : projectRow(projectionSource(program), program.projections, projections, values)}
    ${bindProgramSql(program.after, values)}
    SELECT inserted.*,
      CASE WHEN inserted.id IS NULL THEN ${hasRevisionJournalTrigger(tables, entity)} END
        AS ${sql.identifier(JOURNALED_COLUMN)}
    FROM (SELECT 1) AS attempt
    LEFT JOIN ${sql.identifier(program.inserted)} AS inserted ON TRUE
  `;
}

export type RecordedCreateStatements = Readonly<{
  node: (input: RecordedNodeCreateInput, timestamp: string) => SQL;
  edge: (input: RecordedEdgeCreateInput, timestamp: string) => SQL;
}>;

/** What the statements of both entities bind beside the row's stored values. */
function recordedFields(
  input: RecordedNodeCreateInput | RecordedEdgeCreateInput,
  timestamp: string,
): RecordedCreateFields {
  const { params, historyId, schemaFence } = input;
  return {
    kind: params.kind,
    id: params.id,
    timestamp,
    historyId,
    schemaGraphId: schemaFence.graphId,
    schemaVersion: schemaFence.expectedVersion,
  };
}

/** The statements for an input, rendered once per program and shape. */
export function createRecordedCreateStatements(
  tables: Tables,
  compile: StatementCompiler,
  endpointLock: RowLockClause,
  projectionWriters: NodeProjectionWriters,
): RecordedCreateStatements {
  const { bindFields } = createStatementTemplates(
    compile,
    MAX_RECORDED_CREATE_TEMPLATES,
  );
  return {
    node(input, timestamp) {
      const { params, claim, program } = input;
      const projections = buildNodeProjections(
        projectionWriters,
        params,
        input.projections,
        projectionSource(program),
        timestamp,
      )?.map((fragment, ordinal) => liftProjection(fragment, ordinal));
      if (
        (claim === undefined) !== (program.claim === undefined) ||
        projections?.length !== (program.projections?.written.length ?? 0)
      ) {
        throw new CompilerInvariantError(
          "A recorded create was given a program that does not match its claim and projections.",
          { graphId: params.graphId, kind: params.kind },
        );
      }
      const stored = nodeInsertValues(params, timestamp);
      return bindFields(
        [program.key, ...projections.map(({ text }) => text)].join("\n"),
        {
          ...program.constants,
          ...Object.fromEntries(projections.flatMap(({ bound }) => bound)),
          ...stored,
          ...recordedFields(input, timestamp),
          claimAxis: claim?.axis,
          claimConstraint: claim?.constraintName,
          claimKey: claim?.key,
        },
        (values: NamedValues) =>
          buildRecordedCreate(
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
    edge(input, timestamp) {
      const { params, program } = input;
      const lockOrder = liveEndpointLockOrder(params);
      return bindFields(
        `${program.key}:${lockOrder.join(">")}`,
        {
          ...program.constants,
          ...edgeInsertStoredValues(params, timestamp),
          ...recordedFields(input, timestamp),
        },
        (values) =>
          buildRecordedCreate(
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
  };
}
