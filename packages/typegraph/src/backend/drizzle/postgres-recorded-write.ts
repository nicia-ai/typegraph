import { StoreNotInitializedError } from "../../errors";
import { requireDefined } from "../../utils/presence";
import {
  isNotNullColumnViolation,
  isRefusedStatementError,
} from "../../utils/sql-errors";
import { createAtomicSqlProgramExecutor } from "../capabilities/atomic-sql-program";
import type {
  CompareAndSetRead,
  RecordedNodeCreateInput,
  RecordedNodeDeleteInput,
  RecordedNodeUpdateInput,
  RecordedWriteExecutor,
} from "../capabilities/recorded-write";
import { nowIso } from "../row-mappers";
import type {
  CompareAndSetNodeParams,
  EdgeRow,
  NodeRow,
  RowProps,
  SchemaWriteFenceParams,
} from "../types";
import type { ContributionMaterializer } from "./contribution-materializations";
import type { SqlExecutionAdapter } from "./execution/types";
import type { StatementCompiler } from "./operations/bound-statement";
import {
  nodeProjectionRequirements,
  type NodeProjectionWriters,
} from "./operations/node-projections";
import {
  COMPARE_AND_SET_FENCE_MATCHED,
  COMPARE_AND_SET_PATCHED_PROPS,
} from "./operations/nodes";
import { createPrecompiledCompareAndSetRead } from "./operations/precompiled-node-set-update";
import {
  buildRecordedNodeDelete,
  createRecordedWriteStatements,
  readRecordedWriteReply,
  type RecordedNodeTombstoneReply,
} from "./operations/recorded-write";
import type { RowLockClause, Tables } from "./operations/shared";

type Statement = Parameters<SqlExecutionAdapter["execute"]>[0];

/** The PostgreSQL executor of writes that record history in one statement. */
export function createPostgresRecordedWrites(
  deps: Readonly<{
    tables: Tables;
    compile: StatementCompiler;
    execution: SqlExecutionAdapter;
    /** The most bind parameters one statement may carry. */
    maxBindParameters: number;
    /** The lock an edge takes on its endpoints. */
    endpointLock: RowLockClause;
    /** The lock a delete takes on its nodes. */
    deleteLock: RowLockClause;
    /** The constraint a delete violates when a live edge names its node. */
    restrictedDelete: Readonly<{ table: string; column: string }>;
    projections: NodeProjectionWriters;
    contributions: Pick<
      ContributionMaterializer,
      "assertNodeInsertProjections"
    >;
    toNodeRow: (row: Record<string, unknown>) => NodeRow;
    toEdgeRow: (row: Record<string, unknown>) => EdgeRow;
  }>,
): RecordedWriteExecutor {
  const {
    tables,
    compile,
    execution,
    endpointLock,
    deleteLock,
    toNodeRow,
    toEdgeRow,
  } = deps;
  const statements = createRecordedWriteStatements(
    tables,
    compile,
    endpointLock,
    deps.projections,
  );
  const compareAndSetRead = createPrecompiledCompareAndSetRead(
    tables,
    "postgres",
    compile,
  );
  // Learned from a decline alone: a trigger installed later declines the next
  // statement, and one removed later only leaves the portable path in use.
  let journaled = false;

  async function write<Row>(
    query: Statement,
    toRow: (row: Record<string, unknown>) => Row,
  ): Promise<Row | undefined> {
    const rows = await writeAll(query, toRow);
    return rows?.[0];
  }

  async function writeAll<Row>(
    query: Statement,
    toRow: (row: Record<string, unknown>) => Row,
  ): Promise<readonly Row[] | undefined> {
    const replied = await execution.execute<Record<string, unknown>>(query);
    const reply = readRecordedWriteReply(requireDefined(replied[0]));
    if ("row" in reply) return replied.map((row) => toRow(row));
    journaled = reply.journaled;
    return;
  }

  /**
   * A write whose search or embedding storage is not ready, or refuses a
   * value, declines: the transaction it then runs in reports that as it reports
   * everything else.
   */
  async function writeProjectedNode(
    { params, projections }: RecordedNodeCreateInput | RecordedNodeUpdateInput,
    statement: () => Statement,
  ): Promise<NodeRow | undefined> {
    if (projections.length === 0) return write(statement(), toNodeRow);
    try {
      await deps.contributions.assertNodeInsertProjections(
        params.graphId,
        nodeProjectionRequirements(params, projections),
      );
    } catch (error) {
      if (error instanceof StoreNotInitializedError) return;
      throw error;
    }
    try {
      return await write(statement(), toNodeRow);
    } catch (error) {
      if (isRefusedStatementError(error)) return;
      throw error;
    }
  }

  async function readCompareAndSet(
    params: CompareAndSetNodeParams,
    schemaFence: SchemaWriteFenceParams,
  ): Promise<CompareAndSetRead> {
    const query = compareAndSetRead(params, schemaFence);
    if (execution.compile(query).params.length > deps.maxBindParameters)
      return { kind: "undecided" };
    const rows = await execution.execute<Record<string, unknown>>(query);
    const row = requireDefined(rows[0]);
    if (row[COMPARE_AND_SET_FENCE_MATCHED] !== true)
      return { kind: "undecided" };
    if (row["id"] === null) return { kind: "unmatched" };
    return {
      kind: "found",
      existing: toNodeRow(row),
      props: row[COMPARE_AND_SET_PATCHED_PROPS] as RowProps,
    };
  }

  const programs = createAtomicSqlProgramExecutor(execution);

  /**
   * A delete of more ids than one statement may bind declines, and is split in
   * the transaction. A refused restriction declines as well. The transaction then finds the edge
   * and names it, or finds that the time was another writer's.
   */
  async function deleteNodes(
    input: RecordedNodeDeleteInput,
  ): Promise<number | undefined> {
    if (programs === undefined) return undefined;
    const built = buildRecordedNodeDelete(tables, deleteLock, input, nowIso());
    const tombstone = execution.compile(built.tombstone);
    const completion = execution.compile(built.completion);
    if (
      [tombstone, completion].some(
        ({ params }) => params.length > deps.maxBindParameters,
      )
    )
      return undefined;
    try {
      const reply = await programs.execute<
        RecordedNodeTombstoneReply | "completed",
        RecordedNodeTombstoneReply
      >({
        slots: [
          {
            statement: tombstone,
            cardinality: "one",
            decode: ([row]) =>
              requireDefined(row) as RecordedNodeTombstoneReply,
          },
          {
            statement: completion,
            cardinality: "one",
            decode: () => "completed" as const,
          },
        ],
        assemble: ([first]) => first as RecordedNodeTombstoneReply,
      });
      if (reply.admitted) return reply.tombstoned;
      journaled = reply.journaled;
      return undefined;
    } catch (error) {
      if (isNotNullColumnViolation(error, deps.restrictedDelete))
        return undefined;
      throw error;
    }
  }

  return {
    isAvailable: () => !journaled,
    deleteNodes,
    readCompareAndSet,
    createNode: (input) =>
      writeProjectedNode(input, () => statements.node(input, nowIso())),
    async createNodes(input) {
      const statement = statements.nodes(input, nowIso());
      return statement === undefined ? undefined : (
          writeAll(statement, toNodeRow)
        );
    },
    createEdge: (input) => write(statements.edge(input, nowIso()), toEdgeRow),
    reviseNode: (input) =>
      writeProjectedNode(input, () => statements.nodeUpdate(input, nowIso())),
    reviseEdge: (input) =>
      write(statements.edgeUpdate(input, nowIso()), toEdgeRow),
  };
}
