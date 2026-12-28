/**
 * The one-statement node create that records its history
 * (`../../capabilities/recorded-node-create`), on PostgreSQL.
 */
import { getTableName, type Placeholder, type SQL, sql } from "drizzle-orm";

import type { SqlFragment } from "../../../query/sql-fragment";
import {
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

/** Two programs and the four validity shapes of an insert, with room to spare. */
const MAX_RECORDED_CREATE_TEMPLATES = 32;

type RecordedCreateFields = NodeInsertValues &
  RecordedNodeCreateValues &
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

/** Builds the statement, over values or over the placeholders of a template. */
function buildRecordedNodeCreate(
  tables: Tables,
  input: RecordedNodeCreateInput,
  shape: NodeInsertValues,
  values: NamedValues,
): SQL {
  const { program } = input;
  const { schemaVersions } = tables;
  return sql`
    WITH ${sql.identifier(program.fence)} AS MATERIALIZED (
      SELECT ${schemaVersions.version}
      FROM ${schemaVersions}
      WHERE ${schemaVersions.graphId} = ${values["schemaGraphId"]}
        AND ${schemaVersions.version} = ${values["schemaVersion"]}
        AND ${schemaVersions.isActive} = TRUE
        AND NOT ${hasRevisionJournalTrigger(tables)}
      FOR SHARE
    ), ${bindProgramSql(program.before, values)},
    ${sql.identifier(program.inserted)} AS MATERIALIZED (${buildInsertNodeIfAbsentFromRelation(
      tables,
      shape,
      program.admission,
      values,
    )}), ${bindProgramSql(program.after, values)}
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
    const { params, schemaFence, historyId, program } = input;
    const shape = nodeInsertValues(params, timestamp);
    const fields: RecordedCreateFields = {
      ...shape,
      historyId,
      schemaGraphId: schemaFence.graphId,
      schemaVersion: schemaFence.expectedVersion,
    };
    return bindFields(
      program.key,
      { ...program.constants, ...fields },
      (values) => buildRecordedNodeCreate(tables, input, shape, values),
    );
  };
}
