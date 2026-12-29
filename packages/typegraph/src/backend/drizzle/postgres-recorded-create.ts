import { StoreNotInitializedError } from "../../errors";
import { requireDefined } from "../../utils/presence";
import { isRefusedStatementError } from "../../utils/sql-errors";
import type {
  RecordedCreateExecutor,
  RecordedNodeCreateInput,
} from "../capabilities/recorded-create";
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
  createRecordedCreateStatements,
  readRecordedCreateReply,
} from "./operations/recorded-create";
import type { RowLockClause, Tables } from "./operations/shared";

/** The PostgreSQL executor of creates that record history in one statement. */
export function createPostgresRecordedCreates(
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
): RecordedCreateExecutor {
  const { tables, compile, execution, endpointLock, toNodeRow, toEdgeRow } =
    deps;
  const statements = createRecordedCreateStatements(
    tables,
    compile,
    endpointLock,
    deps.projections,
  );
  // Learned from a decline alone: a trigger installed later declines the next
  // statement, and one removed later only leaves the portable path in use.
  let journaled = false;

  async function create<Row>(
    query: Parameters<SqlExecutionAdapter["execute"]>[0],
    toRow: (row: Record<string, unknown>) => Row,
  ): Promise<Row | undefined> {
    const [replied] = await execution.execute<Record<string, unknown>>(query);
    const reply = readRecordedCreateReply(requireDefined(replied));
    if ("row" in reply) return toRow(reply.row);
    journaled = reply.journaled;
    return;
  }

  /**
   * A create whose search or embedding storage is not ready, or refuses a
   * value, declines: the transaction it then runs in reports that as it reports
   * everything else.
   */
  async function createProjectedNode(
    input: RecordedNodeCreateInput,
  ): Promise<NodeRow | undefined> {
    const { params, projections } = input;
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
      return await create(statements.node(input, nowIso()), toNodeRow);
    } catch (error) {
      if (isRefusedStatementError(error)) return;
      throw error;
    }
  }

  return {
    isAvailable: () => !journaled,
    createNode: (input) =>
      input.projections.length > 0 ?
        createProjectedNode(input)
      : create(statements.node(input, nowIso()), toNodeRow),
    createEdge: (input) => create(statements.edge(input, nowIso()), toEdgeRow),
  };
}
