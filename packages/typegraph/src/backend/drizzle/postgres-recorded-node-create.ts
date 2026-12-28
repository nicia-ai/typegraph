import { requireDefined } from "../../utils/presence";
import type { RecordedNodeCreateExecutor } from "../capabilities/recorded-node-create";
import { nowIso } from "../row-mappers";
import type { NodeRow } from "../types";
import type { SqlExecutionAdapter } from "./execution/types";
import type { StatementCompiler } from "./operations/bound-statement";
import {
  createRecordedNodeCreateStatements,
  readRecordedNodeCreateReply,
} from "./operations/recorded-node-create";
import type { Tables } from "./operations/shared";

/** The PostgreSQL executor of creates that record history in one statement. */
export function createPostgresRecordedNodeCreate(
  deps: Readonly<{
    tables: Tables;
    compile: StatementCompiler;
    execution: SqlExecutionAdapter;
    toNodeRow: (row: Record<string, unknown>) => NodeRow;
  }>,
): RecordedNodeCreateExecutor {
  const { tables, compile, execution, toNodeRow } = deps;
  const statement = createRecordedNodeCreateStatements(tables, compile);
  // Learned from a decline alone: a trigger installed later declines the next
  // statement, and one removed later only leaves the portable path in use.
  let journaled = false;

  return {
    isAvailable: () => !journaled,
    async create(input) {
      const query = statement(input, nowIso());
      const [replied] = await execution.execute<Record<string, unknown>>(query);
      const reply = readRecordedNodeCreateReply(requireDefined(replied));
      if ("row" in reply) return toNodeRow(reply.row);
      journaled = reply.journaled;
      return;
    },
  };
}
