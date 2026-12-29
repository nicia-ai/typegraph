/**
 * The one-statement node create that records its history
 * (`../../capabilities/recorded-node-create`), on PostgreSQL.
 */
import { getTableName, type Placeholder, type SQL, sql } from "drizzle-orm";

import { CompilerInvariantError } from "../../../errors";
import type { SqlFragment } from "../../../query/sql-fragment";
import {
  type RecordedNodeCreateClaimRelations,
  type RecordedNodeCreateInput,
  type RecordedNodeCreateValues,
} from "../../capabilities/recorded-node-create";
import { REVISION_JOURNAL_ENTITY } from "../../revision-journal";
import { postgresIdentifierRegclassName } from "../ddl";
import { toDrizzleSql } from "../execution/types";
import { revisionChangeTriggerName } from "../revision-change-trigger-name";
import type { StatementCompiler } from "./bound-statement";
import {
  buildInsertNodeIfAbsentFromRelation,
  type NodeInsertValues,
  nodeInsertValues,
} from "./nodes";
import type { Tables } from "./shared";
import {
  type BoundValue,
  createStatementTemplates,
} from "./statement-templates";
import {
  buildForeignClaimHoldersFromSource,
  buildInsertUniqueFromSource,
} from "./uniques";

/** A few programs and the four validity shapes of an insert, with room to spare. */
const MAX_RECORDED_CREATE_TEMPLATES = 32;

type RecordedCreateFields = NodeInsertValues &
  RecordedNodeCreateValues &
  Readonly<{
    schemaGraphId: string;
    schemaVersion: number;
    claimAxis?: string;
    claimConstraint?: string;
    claimKey?: string;
  }>;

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
 * Whether the revision journal's trigger is on the node relation. It reads the
 * graph's clock when the statement ends, where one statement has already
 * advanced it, so it would journal the change one revision late. The relation
 * is locked before the statement's snapshot is taken and installing a trigger
 * conflicts with that lock, so a trigger that will fire is one this read sees.
 */
function hasRevisionJournalTrigger(tables: Tables): SQL {
  const nodes = getTableName(tables.nodes);
  const trigger = revisionChangeTriggerName(
    REVISION_JOURNAL_ENTITY.node,
    nodes,
  );
  const relation = postgresIdentifierRegclassName(nodes);
  return sql.raw(
    `EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = to_regclass(${sqlText(relation)}) AND tgname = ${sqlText(trigger)})`,
  );
}

function sqlText(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

/** In the reply of a create that inserted nothing: whether the trigger is on. */
const JOURNALED_COLUMN = "declined_journaled";

/** What a create's one row says: the node it inserted, or why it declined. */
export function readRecordedNodeCreateReply(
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
  relations: RecordedNodeCreateClaimRelations,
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
  relations: RecordedNodeCreateClaimRelations,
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
  relations: RecordedNodeCreateClaimRelations,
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

/** Builds the statement, over values or over the placeholders of a template. */
function buildRecordedNodeCreate(
  tables: Tables,
  input: RecordedNodeCreateInput,
  shape: NodeInsertValues,
  values: NamedValues,
): SQL {
  const { program } = input;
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
        AND NOT ${hasRevisionJournalTrigger(tables)}
        ${claim === undefined ? sql.empty() : wantedClaimIsFree(tables, claim)}
      FOR SHARE
    ), ${bindProgramSql(program.before, values)},
    ${sql.identifier(program.inserted)} AS MATERIALIZED (${buildInsertNodeIfAbsentFromRelation(
      tables,
      shape,
      program.admission,
      values,
    )}), ${claim === undefined ? sql.empty() : claimInsertedRow(tables, program.inserted, claim)}
    ${bindProgramSql(program.after, values)}
    SELECT inserted.*,
      CASE WHEN inserted.id IS NULL THEN ${hasRevisionJournalTrigger(tables)} END
        AS ${sql.identifier(JOURNALED_COLUMN)}
    FROM (SELECT 1) AS attempt
    LEFT JOIN ${sql.identifier(program.inserted)} AS inserted ON TRUE
  `;
}

/** The statement for `input`, rendered once per program and validity shape. */
export function createRecordedNodeCreateStatements(
  tables: Tables,
  compile: StatementCompiler,
): (input: RecordedNodeCreateInput, timestamp: string) => SQL {
  const { bindFields } = createStatementTemplates(
    compile,
    MAX_RECORDED_CREATE_TEMPLATES,
  );
  return (input, timestamp) => {
    const { params, schemaFence, historyId, claim, program } = input;
    if ((claim === undefined) !== (program.claim === undefined)) {
      throw new CompilerInvariantError(
        "A recorded create was given a program that does not match its claim.",
        { graphId: params.graphId, kind: params.kind },
      );
    }
    const shape = nodeInsertValues(params, timestamp);
    const fields: RecordedCreateFields = {
      ...shape,
      historyId,
      schemaGraphId: schemaFence.graphId,
      schemaVersion: schemaFence.expectedVersion,
      ...(claim === undefined ?
        {}
      : {
          claimAxis: claim.axis,
          claimConstraint: claim.constraintName,
          claimKey: claim.key,
        }),
    };
    return bindFields(
      program.key,
      { ...program.constants, ...fields },
      (values) => buildRecordedNodeCreate(tables, input, shape, values),
    );
  };
}
