import { StoreNotInitializedError } from "../../errors";
import { requireDefined } from "../../utils/presence";
import { isRefusedStatementError } from "../../utils/sql-errors";
import type {
  RecordedNodeCreateInput,
  RecordedNodeUpdateInput,
  RecordedWriteExecutor,
} from "../capabilities/recorded-write";
import { nowIso } from "../row-mappers";
import type { EdgeRow, NodeRow } from "../types";
import type { ContributionMaterializer } from "./contribution-materializations";
import type { SqlExecutionAdapter } from "./execution/types";
import type { StatementCompiler } from "./operations/bound-statement";
import {
  nodeProjectionRequirements,
  type NodeProjectionWriters,
} from "./operations/node-projections";
import {
  createRecordedWriteStatements,
  readRecordedWriteReply,
} from "./operations/recorded-write";
import type { RowLockClause, Tables } from "./operations/shared";

type Statement = Parameters<SqlExecutionAdapter["execute"]>[0];

/** The PostgreSQL executor of writes that record history in one statement. */
export function createPostgresRecordedWrites(
  deps: Readonly<{
    tables: Tables;
    compile: StatementCompiler;
    execution: SqlExecutionAdapter;
    /** The lock an edge takes on its endpoints. */
    endpointLock: RowLockClause;
    projections: NodeProjectionWriters;
    contributions: Pick<
      ContributionMaterializer,
      "assertNodeInsertProjections"
    >;
    toNodeRow: (row: Record<string, unknown>) => NodeRow;
    toEdgeRow: (row: Record<string, unknown>) => EdgeRow;
  }>,
): RecordedWriteExecutor {
  const { tables, compile, execution, endpointLock, toNodeRow, toEdgeRow } =
    deps;
  const statements = createRecordedWriteStatements(
    tables,
    compile,
    endpointLock,
    deps.projections,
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

  return {
    isAvailable: () => !journaled,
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
