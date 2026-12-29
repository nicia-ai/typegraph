import { requireDefined } from "../../utils/presence";
import type { RecordedCreateExecutor } from "../capabilities/recorded-create";
import { nowIso } from "../row-mappers";
import type { EdgeRow, NodeRow } from "../types";
import type { SqlExecutionAdapter } from "./execution/types";
import type { StatementCompiler } from "./operations/bound-statement";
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

  return {
    isAvailable: () => !journaled,
    createNode: (input) => create(statements.node(input, nowIso()), toNodeRow),
    createEdge: (input) => create(statements.edge(input, nowIso()), toEdgeRow),
  };
}
